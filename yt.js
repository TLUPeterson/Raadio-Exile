const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  StreamType,
  entersState,
} = require('@discordjs/voice');
const { EmbedBuilder } = require('discord.js');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const prism = require('prism-media');

const execFileAsync = promisify(execFile);
const pythonCommand = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'py' : 'python3');
const ytDlpTimeoutMs = Number(process.env.YTDLP_TIMEOUT_MS) || 60_000;

function getYouTubeCookieFilePath() {
  const cookieFile = process.env.YOUTUBE_COOKIE_FILE?.trim();
  if (!cookieFile) return null;
  return path.resolve(cookieFile);
}

function getYouTubeCookieString() {
  const cookieFile = getYouTubeCookieFilePath();
  if (cookieFile && fs.existsSync(cookieFile)) {
    const fileContents = fs.readFileSync(cookieFile, 'utf8');
    const pairs = [];

    for (const line of fileContents.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const parts = trimmed.split('\t');
      if (parts.length >= 7) {
        const name = parts[5];
        const value = parts.slice(6).join('\t');
        if (name) {
          pairs.push(`${name}=${value}`);
        }
      }
    }

    if (pairs.length > 0) {
      return pairs.join('; ');
    }
  }

  return process.env.YOUTUBE_COOKIE?.trim() || null;
}

function buildYtDlpCookieFile() {
  const existingCookieFile = getYouTubeCookieFilePath();
  if (existingCookieFile && fs.existsSync(existingCookieFile)) {
    return { filePath: existingCookieFile, temporary: false };
  }

  const cookieString = getYouTubeCookieString();
  if (!cookieString) return null;

  const lines = [
    '# Netscape HTTP Cookie File',
  ];

  for (const part of cookieString.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) continue;

    const name = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    if (!name) continue;

    lines.push(`.youtube.com\tTRUE\t/\tTRUE\t2147483647\t${name}\t${value}`);
  }

  if (lines.length === 1) return null;

  const filePath = path.join(os.tmpdir(), `raadio-exile-ytdlp-cookies-${process.pid}.txt`);
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  return { filePath, temporary: true };
}

async function runYtDlp(args) {
  const cookieFile = buildYtDlpCookieFile();
  const fullArgs = [
    '-m',
    'yt_dlp',
    '--js-runtimes',
    process.env.YTDLP_JS_RUNTIME || 'node',
  ];

  if (cookieFile) {
    fullArgs.push('--cookies', cookieFile.filePath);
  }

  fullArgs.push(...args);

  try {
    return await execFileAsync(pythonCommand, fullArgs, {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout: ytDlpTimeoutMs,
    });
  } finally {
    if (cookieFile?.temporary) {
      fs.rmSync(cookieFile.filePath, { force: true });
    }
  }
}

function getOrCreateState(message, guildStates) {
  const guildId = message.guild.id;
  let state = guildStates.get(guildId);

  if (!state) {
    state = {
      connection: null,
      player: null,
      queue: [],
      currentSourceType: null,
      textChannel: null,
      timeoutId: null,
      emptyChannelTimeoutId: null,
      connectionListenersAttached: false,
      playerListenersAttached: false,
      lastPlayedRadioKey: null,
      lastPlayedRadioInfo: null,
      nowPlayingRadioMsgId: null,
      announcementIntervalId: null,
      isAnnouncementPlaying: false,
      resumeRadioAfterAnnouncement: false,
      currentYtDlpProcess: null,
    };
    guildStates.set(guildId, state);
  }

  state.textChannel = message.channel;
  clearTimeout(state.timeoutId);
  return state;
}

function extractVideoId(input) {
  if (!input) return null;

  const trimmed = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    const isYouTubeHost = hostname === 'youtube.com' || hostname.endsWith('.youtube.com');
    if (!isYouTubeHost && hostname !== 'youtu.be') return null;

    if (hostname === 'youtu.be') {
      return url.pathname.split('/').filter(Boolean)[0] || null;
    }

    if (url.pathname === '/watch') {
      return url.searchParams.get('v');
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'embed') {
      return parts[1] || null;
    }
  } catch {
    return null;
  }

  return null;
}

function normalizeThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return [];
  return thumbnails
    .map((thumbnail) => {
      if (!thumbnail) return null;
      if (typeof thumbnail === 'string') return { url: thumbnail };
      return { url: thumbnail.url || thumbnail[0]?.url || null };
    })
    .filter((thumbnail) => thumbnail?.url);
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'N/A';

  const rounded = Math.round(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const remainingSeconds = rounded % 60;

  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
    : `${minutes}:${String(remainingSeconds).padStart(2, '0')}`;
}

function normalizeVideoFromYtDlp(info, fallbackUrl) {
  const videoId = info?.id || extractVideoId(fallbackUrl);
  if (!videoId) return null;

  const thumbnails = normalizeThumbnail(info.thumbnails);
  if (info.thumbnail && !thumbnails.some((thumbnail) => thumbnail.url === info.thumbnail)) {
    thumbnails.unshift({ url: info.thumbnail });
  }

  return {
    id: videoId,
    title: info.title || 'Unknown title',
    url: info.webpage_url || fallbackUrl || `https://www.youtube.com/watch?v=${videoId}`,
    thumbnails,
    durationRaw: info.duration_string || formatDuration(info.duration),
  };
}

async function ensureVoiceConnection(message, guildStates) {
  const voiceChannel = message.member?.voice?.channel;
  if (!voiceChannel) {
    await message.reply('Liitu esmalt häälekanaliga!');
    return null;
  }

  const guildId = message.guild.id;
  const state = getOrCreateState(message, guildStates);

  try {
    if (
      !state.connection ||
      state.connection.state?.status === VoiceConnectionStatus.Destroyed ||
      state.connection.state?.status === VoiceConnectionStatus.Disconnected
    ) {
      if (state.connection && state.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
        try {
          state.connection.destroy();
        } catch (_) {}
      }

      state.connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId,
        adapterCreator: message.guild.voiceAdapterCreator,
      });
      state.connection.rejoinAttempts = 0;
      state.connectionListenersAttached = false;
      console.log(`[YT] joinVoiceChannel called for guild ${guildId} (${voiceChannel.name})`);
    } else if (state.connection.joinConfig?.channelId !== voiceChannel.id) {
      await message.reply(
        `Olen juba teises kanalis (${message.guild.channels.cache.get(state.connection.joinConfig.channelId)?.name}). Liiguta mind või kasuta \`!stop\`.`
      );
      return null;
    }

    await entersState(state.connection, VoiceConnectionStatus.Ready, 20_000);
    return { guildId, state };
  } catch (error) {
    console.error(`[YT] Error joining/connecting to voice channel for guild ${guildId}:`, error);
    try {
      if (state.connection && state.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
        state.connection.destroy();
      }
    } catch (_) {}
    guildStates.delete(guildId);
    await message.reply('Ei saanud häälekanaliga ühendust luua.');
    return null;
  }
}

async function searchFirstVideo(query) {
  const videoId = extractVideoId(query);
  const target = videoId
    ? `https://www.youtube.com/watch?v=${videoId}`
    : `ytsearch1:${query}`;
  const selectionArgs = videoId
    ? ['--no-playlist']
    : ['--flat-playlist', '--playlist-end', '1'];
  const { stdout } = await runYtDlp([
    ...selectionArgs,
    '--skip-download',
    '--dump-json',
    '--',
    target,
  ]);

  const jsonLine = stdout.split(/\r?\n/).find((line) => line.trim());
  if (!jsonLine) return null;

  return normalizeVideoFromYtDlp(JSON.parse(jsonLine), videoId ? target : null);
}

async function resolveYtDlpStream(videoUrl) {
  const { stdout } = await runYtDlp([
    '-f',
    'bestaudio/best',
    '--dump-single-json',
    '--no-playlist',
    '--',
    videoUrl,
  ]);
  const info = JSON.parse(stdout.trim());

  if (!info.url) {
    throw new Error('yt-dlp did not return a stream URL');
  }

  return { url: info.url, httpHeaders: info.http_headers || {} };
}

function buildFfmpegHeaderArgs(httpHeaders) {
  const serializedHeaders = Object.entries(httpHeaders || {})
    .filter(([name, value]) => name && value != null)
    .map(([name, value]) => `${String(name).replace(/[\r\n:]/g, '')}: ${String(value).replace(/[\r\n]/g, '')}\r\n`)
    .join('');

  return serializedHeaders ? ['-headers', serializedHeaders] : [];
}

function addToQueue(message, video, guildId, guildStates, options = {}) {
  const { announce = true } = options;
  const state = guildStates.get(guildId);
  if (!state || !video) return false;

  state.queue.push(video);

  if (announce) {
    const queueEmbed = new EmbedBuilder()
      .setColor('#FF0000')
      .setTitle('Lisatud järjekorda')
      .setDescription(`[${video.title}](${video.url})\nKestus: ${video.durationRaw || 'N/A'}`)
      .setThumbnail(video.thumbnails?.[0]?.url || null)
      .setFooter({ text: `Lisas: ${message.author.tag}` });

    message.channel.send({ embeds: [queueEmbed] }).catch(console.error);
  }

  if (!state.player || state.player.state.status === AudioPlayerStatus.Idle || state.currentSourceType !== 'youtube') {
    playFromQueue(guildId, guildStates);
  }

  return true;
}

async function queueFromSearch(message, query, guildStates, options = {}) {
  const connectionInfo = await ensureVoiceConnection(message, guildStates);
  if (!connectionInfo) return { ok: false, reason: 'voice' };

  try {
    const video = await searchFirstVideo(query);
    if (!video) {
      return { ok: false, reason: 'not_found', query };
    }

    addToQueue(message, video, connectionInfo.guildId, guildStates, options);
    return { ok: true, video, query };
  } catch (error) {
    console.error(`[YT] Error resolving YouTube video for guild ${connectionInfo.guildId}:`, error);
    return { ok: false, reason: 'search_error', query, error };
  }
}

async function queueMultipleSearches(message, queries, guildStates) {
  const results = [];
  for (const query of queries) {
    const result = await queueFromSearch(message, query, guildStates, { announce: false });
    results.push(result);
  }
  return results;
}

async function playYouTube(message, args, guildStates) {
  if (!args.length) {
    return message.reply("Palun sisesta YouTube'i otsingusõna või link.");
  }

  try {
    await message.react('🔍').catch(() => {});
    const result = await queueFromSearch(message, args.join(' '), guildStates);
    await message.reactions.removeAll().catch(() => {});

    if (!result.ok) {
      if (result.reason === 'voice') return;
      if (result.reason === 'not_found') {
        return message.reply("Ei leidnud selle päringuga YouTube'i videot.");
      }
      return message.reply("YouTube'i otsingul tekkis viga.");
    }
  } catch (error) {
    console.error('[YT] Unexpected playYouTube error:', error);
    await message.reactions.removeAll().catch(() => {});
    return message.reply("YouTube'i otsingul tekkis viga.");
  }
}

async function playFromQueue(guildId, guildStates) {
  const state = guildStates.get(guildId);
  if (!state) {
    console.log(`[YT Playback] No state for guild ${guildId}`);
    return;
  }

  if (!state.connection || state.connection.state?.status === VoiceConnectionStatus.Destroyed) {
    console.log(`[YT Playback] No usable connection for guild ${guildId}`);
    guildStates.delete(guildId);
    return;
  }

  try {
    if (state.connection.state.status !== VoiceConnectionStatus.Ready) {
      console.log(`[YT Playback] Waiting for connection to be Ready for guild ${guildId}`);
      await entersState(state.connection, VoiceConnectionStatus.Ready, 15_000);
    }
  } catch (error) {
    console.error(`[YT Playback] Connection did not become Ready for guild ${guildId}:`, error);
    try {
      if (state.connection && state.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
        state.connection.destroy();
      }
    } catch (_) {}
    guildStates.delete(guildId);
    return;
  }

  if (!state.queue || state.queue.length === 0) {
    console.log(`[YT Playback] Queue empty for guild ${guildId}`);
    state.currentSourceType = null;
    state.timeoutId = setTimeout(() => {
      const latestState = guildStates.get(guildId);
      if (latestState && latestState.connection && latestState.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        const playerIdle = !latestState.player || latestState.player.state.status === AudioPlayerStatus.Idle;
        const queueEmpty = !latestState.queue || latestState.queue.length === 0;
        if (playerIdle && queueEmpty) {
          latestState.textChannel?.send("YouTube'i järjekord on tühi, lahkun kanalist passiivsuse tõttu.").catch(console.error);
          try {
            latestState.connection.destroy();
          } catch (_) {}
        }
        guildStates.delete(guildId);
      }
    }, 300_000);

    state.textChannel?.send("YouTube'i järjekord on tühi.").catch(console.error);
    return;
  }

  if (state.player && state.currentSourceType && state.currentSourceType !== 'youtube') {
    console.log(`[YT Playback] Stopping previous source (${state.currentSourceType}) for guild ${guildId}`);
    try {
      state.player.stop(true);
    } catch (_) {}
  }

  state.currentSourceType = 'youtube';
  const video = state.queue[0];

  if (!state.player) {
    state.player = createAudioPlayer();
    state.playerListenersAttached = false;
    attachLocalPlayerListeners(guildId, guildStates);
    state.connection.subscribe(state.player);
    console.log(`[YT Playback] Created and subscribed new player for guild ${guildId}`);
  } else if (!state.connection.state.subscription || state.connection.state.subscription.player !== state.player) {
    state.connection.subscribe(state.player);
    console.log(`[YT Playback] Resubscribed player for guild ${guildId}`);
  }

  try {
    console.log(`[YT Playback] Streaming: ${video.title} (${video.url}) for guild ${guildId}`);
    const stream = await resolveYtDlpStream(video.url);
    const ffmpegStream = new prism.FFmpeg({
      args: [
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-analyzeduration', '0',
        '-loglevel', '0',
        ...buildFfmpegHeaderArgs(stream.httpHeaders),
        '-i', stream.url,
        '-map_metadata', '-1',
        '-c:a', 'libopus',
        '-ar', '48000',
        '-ac', '2',
        '-f', 'ogg',
      ],
    });
    state.currentYtDlpProcess = ffmpegStream;

    const resource = createAudioResource(ffmpegStream, { inputType: StreamType.OggOpus });
    state.player.play(resource);

    try {
      await entersState(state.player, AudioPlayerStatus.Playing, 5_000);
      console.log(`[YT Playback] Player now Playing for guild ${guildId}`);
    } catch (error) {
      console.warn(`[YT Playback] Player did not enter Playing state in time for guild ${guildId}:`, error?.message || error);
    }

    const playingEmbed = new EmbedBuilder()
      .setColor('#FF0000')
      .setTitle('Mängib nüüd (YouTube)')
      .setDescription(`[${video.title}](${video.url})\nKestus: ${video.durationRaw || 'N/A'}`)
      .setThumbnail(video.thumbnails?.[0]?.url || null)
      .setTimestamp();

    state.textChannel?.send({ embeds: [playingEmbed] }).catch(console.error);
  } catch (error) {
    console.error(`[YT Playback] Error playing ${video?.title || 'unknown'} for guild ${guildId}:`, error);
    state.textChannel?.send(`Viga video mängimisel: ${error.message || error}`).catch(console.error);
    state.queue.shift();
    playFromQueue(guildId, guildStates);
  }
}

function attachLocalPlayerListeners(guildId, guildStates) {
  const state = guildStates.get(guildId);
  if (!state || !state.player || state._localPlayerListenersAttached) return;

  state._localPlayerListenersAttached = true;

  state.player.on(AudioPlayerStatus.Idle, (oldState) => {
    const currentState = guildStates.get(guildId);
    if (!currentState) return;

    currentState.currentYtDlpProcess = null;

    if (oldState?.status === AudioPlayerStatus.Playing) {
      currentState.queue.shift();
      if (currentState.queue && currentState.queue.length > 0) {
        setImmediate(() => playFromQueue(guildId, guildStates));
      } else {
        currentState.currentSourceType = null;
        currentState.textChannel?.send('Järjekord lõppes.').catch(console.error);
        clearTimeout(currentState.timeoutId);
        currentState.timeoutId = setTimeout(() => {
          const latest = guildStates.get(guildId);
          if (latest && latest.connection && latest.connection.state.status !== VoiceConnectionStatus.Destroyed) {
            try {
              latest.connection.destroy();
            } catch (_) {}
            guildStates.delete(guildId);
          }
        }, 300_000);
      }
    } else {
      console.log(`[YT Local Listener] Idle but previous status not Playing for guild ${guildId} (was ${oldState?.status})`);
    }
  });

  state.player.on('error', (error) => {
    const currentState = guildStates.get(guildId);
    if (!currentState) return;

    currentState.currentYtDlpProcess = null;
    console.error(`[YT Local Listener] Player error for guild ${guildId}:`, error);
    currentState.textChannel?.send(`Pleieri viga: ${error.message || error}`).catch(console.error);

    if (currentState.queue && currentState.queue.length > 0) {
      currentState.queue.shift();
      setImmediate(() => playFromQueue(guildId, guildStates));
    } else {
      try {
        currentState.connection?.destroy();
      } catch (_) {}
      guildStates.delete(guildId);
    }
  });

  state.player.on(AudioPlayerStatus.Playing, () => {
    const currentState = guildStates.get(guildId);
    if (!currentState) return;
    clearTimeout(currentState.timeoutId);
    console.log(`[YT Local Listener] Player started playing (guild ${guildId}).`);
  });
}

async function skipSong(message, guildStates) {
  const guildId = message.guild.id;
  const state = guildStates.get(guildId);

  if (!state || !state.player) {
    return message.reply('Praegu ei mängi midagi.');
  }
  if (state.currentSourceType !== 'youtube') {
    return message.reply("Praegu ei mängi YouTube'i järjekord, ei saa vahele jätta.");
  }
  if (!state.queue || state.queue.length <= 1) {
    if (!state.queue || state.queue.length === 0) {
      return message.reply('Järjekord on tühi, midagi pole vahele jätta.');
    }
    return message.reply('Järjekorras pole peale praeguse rohkem laule.');
  }

  const skippedVideo = state.queue[0];
  message.reply(`Jätan vahele: ${skippedVideo.title}`).catch(console.error);
  try {
    state.player.stop(true);
  } catch (error) {
    console.error('[skipSong] player.stop error', error);
  }
}

async function showQueue(message, guildStates) {
  const guildId = message.guild.id;
  const state = guildStates.get(guildId);

  if (!state || !state.queue || state.queue.length === 0) {
    return message.reply('Järjekord on tühi.');
  }

  const nowPlaying = state.queue[0];
  const upcoming = state.queue.slice(1, 11);

  const embed = new EmbedBuilder()
    .setColor('#FF0000')
    .setTitle('Muusika järjekord')
    .setDescription(
      `**Praegu mängib:**\n[${nowPlaying.title}](${nowPlaying.url}) - ${nowPlaying.durationRaw || 'N/A'}\n\n` +
      (upcoming.length > 0
        ? `**Järgmisena (${upcoming.length}/${state.queue.length - 1}):**\n` +
          upcoming.map((video, index) => `${index + 1}. [${video.title}](${video.url}) - ${video.durationRaw || 'N/A'}`).join('\n')
        : 'Rohkem laule järjekorras pole.') +
      (state.queue.length > 11 ? `\n...ja veel ${state.queue.length - 11} laulu.` : '')
    )
    .setTimestamp();

  message.channel.send({ embeds: [embed] }).catch(console.error);
}

module.exports = {
  playYouTube,
  playFromQueue,
  queueFromSearch,
  queueMultipleSearches,
  skipSong,
  showQueue,
};
