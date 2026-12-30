// radio.js
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource,
  AudioPlayerStatus, StreamType, VoiceConnectionStatus, entersState
} = require('@discordjs/voice');
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder, ComponentType, escapeMarkdown
} = require('discord.js');
const https = require('https');
const http = require('http');
const { pipeline } = require('stream');
const { URL } = require('url');
const prism = require('prism-media');
const { AdMixer } = require('./adMixer');
const { IcyMetadataStream, parseTitle } = require('./icyMetadata');
const pool = require('./poolClient');
const { getStationId } = require('./favorites');

const RADIO_CONNECT_TIMEOUT_MS = Number(process.env.RADIO_CONNECT_TIMEOUT_MS || 15_000);
const TITLE_UPDATE_INTERVAL_MS = 15_000;
// How loud the radio stays under an ad: 0 is silent, 1 is normal.
const parsedAdRadioVolume = Number.parseFloat(process.env.ANNOUNCEMENT_RADIO_VOLUME);
const AD_RADIO_VOLUME = parsedAdRadioVolume >= 0 && parsedAdRadioVolume <= 1 ? parsedAdRadioVolume : 0.08;
// Brings ads to about the loudness of the stations. The usual loudnorm filter
// makes ads of a few seconds quieter instead.
const AD_LOUDNESS_FILTER = 'speechnorm=e=12:p=0.9,' +
  'acompressor=threshold=-18dB:ratio=4:makeup=3,alimiter=limit=0.84:level=false';
const HLS_CONTENT_TYPE_PATTERN = /(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl)/i;

function isHlsStream(url, contentType = '') {
  try {
    if (new URL(url).pathname.toLowerCase().endsWith('.m3u8')) return true;
  } catch (_) {}
  return HLS_CONTENT_TYPE_PATTERN.test(String(contentType));
}

// Static Estonian stations
const radioChannels = {
  'raadio2': {
    name: 'Raadio 2',
    url: 'https://icecast.err.ee/raadio2madal.mp3',
    logo: 'https://s.err.ee/www/images/favicon/R2Favicon@2x.png',
    color: '#FF0000'
  },
  'viker': {
    name: 'Vikerraadio',
    url: 'https://icecast.err.ee/vikerraadiomadal.mp3',
    logo: 'https://s.err.ee/www/images/favicon/Vikr_favicon@2x.png',
    color: '#0066CC'
  },
  'kuku': {
    name: 'Raadio Kuku',
    url: 'https://router.euddn.net/8103046e16b71d15d692b57c187875c7/kuku_low.mp3',
    logo: 'https://kuku.postimees.ee/apple-touch-icon.png',
    color: '#FF6600'
  },
  'skyplus': {
    name: 'SkyPlus',
    url: 'https://stream.skymedia.ee/live/SKYPLUS',
    logo: 'https://sky.ee/storage/radio-stations/2026/03/Station-Icon-1024x1024.png',
    color: '#F4D03F'
  },
  'elmar': {
    name: 'Raadio Elmar',
    url: 'https://router.euddn.net/8103046e16b71d15d692b57c187875c7/elmar_low.mp3',
    logo: 'https://elmar.postimees.ee/favicons/elmar/apple-touch-icon.png',
    color: '#E67E22'
  },
  'retro': {
    name: 'Retro FM',
    url: 'https://stream.skymedia.ee/live/RETRO',
    logo: 'https://sky.ee/storage/radio-stations/2026/03/Station-Icon-1024x1024-1.png',
    color: '#8E44AD'
  },
  'power': {
    name: 'Power Hit Radio',
    url: 'https://ice.leviracloud.eu/phr96-aac',
    logo: 'https://raadiod.tv3.ee/wp-content/themes/tv3-raadiod/assets/favicons/power/apple-touch-icon-144x144.png',
    color: '#E74C3C'
  },
  'rock': {
    name: 'Rock FM',
    url: 'https://stream.skymedia.ee/live/rck',
    logo: 'https://sky.ee/storage/radio-stations/2025/12/Rock-FM.png',
    color: '#2C3E50'
  },
  'starfm': {
    name: 'Star FM',
    url: 'https://ice.leviracloud.eu/star320-mp3',
    logo: 'https://raadiod.tv3.ee/wp-content/themes/tv3-raadiod/assets/favicons/star-fm/apple-touch-icon-144x144.png',
    color: '#F1C40F'
  },
  'vomba': {
    name: 'Võmba FM',
    url: 'https://c4.radioboss.fm:18123/stream',
    logo: null,
    color: '#000000'
  },
};

// Addresses that no longer work but may still be saved in favorites or history.
const retiredStreams = new Map([
  ['https://le08.euddn.net/79b78be4e1816bef40e0908f8c2f9a90155ae56b748c3dee2332caf36204d6af17dafbf788e38cb194b274ef1ef30b1815488419930462f9f93e00cb86934efd0072e2bb0505b74ab2511be0f27b9f12799c1aa7fd6d95f6a3bb8d4aa6c275bb39807245e30e6e9747be619be448c339b1495016e93a3b26a4f5628f306d58b48a5785392db6862191c8cf94f3b45b5c8d0bf9463478531d7773a8530139623a7896af20acd286504dc8003ad43c5b58/kuku_low.mp3', 'kuku'],
  ['https://le08.euddn.net/c1ea79029e3f6c126ea59b8e54d9eddec0b9a60e889060bffcfd373a5ee3afc81881f30782fd3d0580e7c0941c6a08d63dba1f5696e01048627e537db0661918a6103996b249df90ecae951f9341b2332893afe0dd1e1d62e12ac0e236276b1d593228e98f8e06dc91d712e9d490731010509ea4599b4fda7a86ea6d03c00a5d003f27b47c34ed2b075382cfd37c11621acd489749d4018c3db1d9fcb8b3e907c3dfe681832423d540786f3bd4173248/elmar_low.mp3', 'elmar'],
  ['https://edge03.cdn.bitflip.ee:8888/SKYPLUS?_i=c1283824', 'skyplus'],
  ['https://edge02.cdn.bitflip.ee:8888/RETRO', 'retro'],
  ['https://edge03.cdn.bitflip.ee:8888/rck?_i=c1283824', 'rock'],
]);

const MAX_STREAM_ATTEMPTS = 3;
const FALLBACK_CONNECT_TIMEOUT_MS = 5_000;

// Addresses to try for a station, in order. Directories list many mirrors of one
// server, so only one address per domain is tried.
function getStreamUrls(station) {
  const replacement = radioChannels[retiredStreams.get(station.url)];
  if (replacement) return [replacement.url];

  const urls = [];
  const domains = new Set();
  for (const url of [station.url, ...(station.fallbackUrls || [])]) {
    let domain;
    try {
      domain = new URL(url).hostname.split('.').slice(-2).join('.');
    } catch (_) {
      continue;
    }
    if (domains.has(domain)) continue;
    domains.add(domain);
    urls.push(url);
  }
  return urls.slice(0, MAX_STREAM_ATTEMPTS);
}

// Stations shown in Now Playing messages, so a message's buttons always act on
// the station in that message and not on whatever is playing at the moment.
const MAX_KNOWN_STATIONS = 500;
const knownStations = new Map();

function rememberStation(station) {
  const id = getStationId(station.url);
  knownStations.delete(id);
  knownStations.set(id, { ...station });
  if (knownStations.size > MAX_KNOWN_STATIONS) knownStations.delete(knownStations.keys().next().value);
  return id;
}

function findKnownStation({ stationId, name }) {
  if (knownStations.has(stationId)) return knownStations.get(stationId);
  return Object.values(radioChannels).find((station) => (stationId
    ? getStationId(station.url) === stationId
    : station.name === name)) || null;
}

function getFinalStream(url, maxRedirects = 5, timeoutMs = RADIO_CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const client = u.protocol === "https:" ? https : http;
    let responseTimeoutId = null;

    const req = client.request(
      u,
      {
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
          Accept: "*/*",
          "Icy-MetaData": "1",
          Connection: "keep-alive",
        },
      },
      (res) => {
        if (responseTimeoutId) {
          clearTimeout(responseTimeoutId);
          responseTimeoutId = null;
        }

        // Follow redirects
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          res.destroy();
          const redirectUrl = new URL(res.headers.location, u).toString();
          return resolve(getFinalStream(redirectUrl, maxRedirects - 1, timeoutMs));
        }

        if (res.statusCode === 200) {
          res.finalUrl = u.toString();
          return resolve(res);
        }

        // Bubble up exact status for your error message
        res.resume(); // drain
        reject(new Error(`HTTP ${res.statusCode}`));
      }
    );

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      responseTimeoutId = setTimeout(() => {
        req.destroy(new Error(`Radio stream response timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    req.on("error", (error) => {
      if (responseTimeoutId) {
        clearTimeout(responseTimeoutId);
        responseTimeoutId = null;
      }
      reject(error);
    });
    req.end();
  });
}

async function openStation(station, onMetadata) {
  const urls = getStreamUrls(station);
  let lastError = new Error('Station has no valid stream address');
  for (const [index, url] of urls.entries()) {
    const isLast = index === urls.length - 1;
    try {
      return await createRadioResource(
        url,
        isLast ? RADIO_CONNECT_TIMEOUT_MS : FALLBACK_CONNECT_TIMEOUT_MS,
        onMetadata
      );
    } catch (error) {
      lastError = error;
      if (!isLast) console.warn(`[Radio] ${station.name}: ${error.message}; trying the next address`);
    }
  }
  throw lastError;
}

async function createRadioResource(streamUrl, timeoutMs, onMetadata = () => {}) {
  // FFmpeg opens HLS playlists itself so it can follow their media segments.
  if (isHlsStream(streamUrl)) {
    console.log(`[Radio] Opening HLS stream through FFmpeg: ${streamUrl}`);
    return createMixedResource(streamUrl);
  }

  const response = await getFinalStream(streamUrl, 5, timeoutMs);
  const finalUrl = response.finalUrl || streamUrl;
  const contentType = response.headers['content-type'] || '';

  if (isHlsStream(finalUrl, contentType)) {
    response.destroy();
    console.log(`[Radio] Detected HLS content; reopening through FFmpeg: ${finalUrl}`);
    return createMixedResource(finalUrl);
  }

  // Without removing them, the titles would be played as noise.
  const metadataInterval = Number(response.headers['icy-metaint']);
  return createMixedResource('-', metadataInterval > 0
    ? [response, new IcyMetadataStream(metadataInterval, onMetadata)]
    : [response]);
}

function createDecoder(input, extraArgs = []) {
  return new prism.FFmpeg({
    args: ['-analyzeduration', '0', '-loglevel', '0', '-i', input, ...extraArgs,
      '-f', 's16le', '-ar', '48000', '-ac', '2'],
  });
}

// Every station plays through a mixer, so ads can play over it. `sources` are
// the streams that feed the decoder when it does not open an address itself.
function createMixedResource(input, sources = []) {
  const mixer = new AdMixer(AD_RADIO_VOLUME);
  // Closes everything together; errors reach the player through `mixer`.
  pipeline([...sources, createDecoder(input), mixer], () => {});
  return createAudioResource(mixer, { inputType: StreamType.Raw, metadata: { mixer } });
}

// Plays an audio file over the current station. The file is decoded first, so
// a broken one never affects the radio. Resolves to false if it did not start.
async function playAdOverRadio(state, filePath, maxDurationMs, onEnd) {
  const decoder = createDecoder(filePath, ['-t', String(maxDurationMs / 1000), '-af', AD_LOUDNESS_FILTER]);
  decoder.on('error', (error) => console.warn(`[Announcements] Could not decode ${filePath}:`, error.message));
  const chunks = [];
  // The prism wrapper never finishes when iterated, its process output does.
  for await (const chunk of decoder.process.stdout) chunks.push(chunk);
  if (state.currentSourceType !== 'radio') return false;
  return state.player?.state.resource?.metadata?.mixer?.playAd(Buffer.concat(chunks), onEnd) || false;
}

async function deleteNowPlayingMessage(state) {
  const messageId = state?.nowPlayingRadioMsgId;
  const channel = state?.nowPlayingRadioChannel || state?.textChannel;
  if (!messageId || !channel) return;
  state.nowPlayingRadioMsgId = null;
  try {
    const message = await channel.messages.fetch(messageId);
    await message.delete();
  } catch (error) {
    if (error.code !== 10008) {
      console.warn(`[Radio] Could not delete Now Playing message ${messageId}:`, error.message);
    }
  }
}

// Menus only the user sees are closed once the Now Playing message is up.
async function closePrivateMenu(interaction) {
  if (interaction.message?.flags?.has(64)) await interaction.deleteReply().catch(() => {});
}

async function resumeRadioStream(guildId, guildStates, options = {}) {
  const { expectedPlaybackGeneration = null } = options;
  const state = guildStates.get(guildId);
  if (!state) return false;
  if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
    return false;
  }

  const channelInfo = state.lastPlayedRadioInfo ||
    (state.lastPlayedRadioKey ? radioChannels[state.lastPlayedRadioKey] : null);

  if (!channelInfo?.url) {
    return false;
  }

  clearTimeout(state.timeoutId);

  if (!state.player) {
    state.player = createAudioPlayer();
    state.playerListenersAttached = false;
  }

  if (!state.connection.state.subscription || state.connection.state.subscription.player !== state.player) {
    state.connection.subscribe(state.player);
  }

  try {
    console.log(`[Radio] Reopening ${channelInfo.name} for guild ${guildId}`);
    const resource = await openStation(channelInfo, state.onRadioMetadata);

    if (guildStates.get(guildId) !== state ||
        (expectedPlaybackGeneration !== null &&
          state.radioPlaybackGeneration !== expectedPlaybackGeneration)) {
      resource.playStream?.destroy();
      console.log(`[Radio] Discarded stale resume for guild ${guildId}`);
      return false;
    }

    state.currentSourceType = 'radio';
    state.player.play(resource);
    console.log(`[Radio] Resumed ${channelInfo.name} for guild ${guildId}`);
    return true;
  } catch (err) {
    console.error(`[Radio] Failed to resume stream for guild ${guildId}:`, err.message);
    state.currentSourceType = null;
    return false;
  }
}

// Buttons for messages about a station that could not be played.
function buildFailureControls(station) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`radio_retry:${rememberStation(station)}`)
      .setLabel('Proovi uuesti')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('radio_pick_other')
      .setLabel('Vali muu jaam')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('radio_stop_this')
      .setLabel('Peata')
      .setStyle(ButtonStyle.Danger)
  );
}

// channelOrKey can be:
//  - string: key in radioChannels
//  - object: { name, url } from FMStream
//
// Every start goes through the pool so a voice channel keeps a single radio.
// If another bot already plays there, that bot changes station instead.
async function playRadioStream(interaction, channelOrKey, guildStates, options = {}) {
  const voiceChannel = interaction.member?.voice?.channel;
  const channelInfo = typeof channelOrKey === 'string' ? radioChannels[channelOrKey] : channelOrKey;
  const start = async () => {
    await startRadioStream(interaction, channelOrKey, guildStates);
    if (guildStates.get(interaction.guildId)?.nowPlayingRadioMsgId) await closePrivateMenu(interaction);
  };
  if (options.routed || !pool.isPooled() || !voiceChannel || !channelInfo?.url) return start();

  const notify = (content) => interaction.followUp({ content, ephemeral: true }).catch(() => {});
  let route;
  try {
    route = await pool.play({
      guildId: interaction.guildId,
      voiceChannelId: voiceChannel.id,
      textChannelId: interaction.channel?.id || null,
      userId: interaction.user?.id || null,
      source: 'discord',
      station: {
        name: channelInfo.name,
        url: channelInfo.url,
        fallbackUrls: channelInfo.fallbackUrls || [],
        logo: channelInfo.logo || null,
        color: channelInfo.color || null,
      },
    });
  } catch (error) {
    console.error(`[Radio] Could not route playback for guild ${interaction.guildId}:`, error);
    await notify('Raadio käivitamine ebaõnnestus. Proovi uuesti.');
    return;
  }

  if (route.noFreeBot) {
    await notify('Kõik raadiobotid on selles serveris juba kasutusel. Peata üks neist või proovi hiljem.');
    return;
  }
  if (route.forwarded) {
    await closePrivateMenu(interaction);
    return;
  }

  try {
    await start();
  } finally {
    pool.release(route.leaseId);
  }
}

async function startRadioStream(interaction, channelOrKey, guildStates) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: 'Liitu esmalt häälekanaliga!', ephemeral: true });
      } else {
        await interaction.reply({ content: 'Liitu esmalt häälekanaliga!', ephemeral: true });
      }
    } catch { }
    return;
  }

  const guildId = interaction.guildId;

  let channelInfo = null;
  let channelKey = null;

  if (typeof channelOrKey === 'string') {
    channelKey = channelOrKey;
    channelInfo = radioChannels[channelKey];
  } else if (channelOrKey && typeof channelOrKey === 'object') {
    channelInfo = channelOrKey;
  }

  if (!channelInfo || !channelInfo.url) {
    console.error('[Radio] Invalid channelOrKey:', channelOrKey);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: 'Vigane raadiokanali valik.', ephemeral: true });
      } else {
        await interaction.reply({ content: 'Vigane raadiokanali valik.', ephemeral: true });
      }
    } catch { }
    return;
  }

  // if (!interaction.deferred && !interaction.replied && interaction.deferreply) {
  // try {
  // await interaction.deferreply({ ephemeral: true });
  // } catch {}
  // }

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
      nowPlayingRadioMsgId: null,
      lastPlayedRadioKey: null,
      lastPlayedRadioInfo: null,
      announcementIntervalId: null,
    };
    guildStates.set(guildId, state);
  }

  state.textChannel = interaction.channel;
  state.lastPlayedRadioKey = channelKey || null;
  state.lastPlayedRadioInfo = { ...channelInfo };
  state.radioPlaybackGeneration = (state.radioPlaybackGeneration || 0) + 1;
  const playbackGeneration = state.radioPlaybackGeneration;
  // False once the radio was stopped or a newer station was picked meanwhile.
  const isCurrent = () => guildStates.get(guildId) === state &&
    state.radioPlaybackGeneration === playbackGeneration;
  state.radioResumePromise = null;
  state.radioFailureCount = 0;
  state.radioStartedAt = null;
  state.radioFailureNoticeGeneration = null;
  if (state.radioRecoveryTimer) {
    clearTimeout(state.radioRecoveryTimer);
    state.radioRecoveryTimer = null;
  }
  clearTimeout(state.timeoutId);

  await deleteNowPlayingMessage(state);
  if (!isCurrent()) return;

  // Voice connection
  try {
    if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed || state.connection.state.status === VoiceConnectionStatus.Disconnected) {
      if (state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        state.connection.destroy();
      }
      state.connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guildId,
        adapterCreator: interaction.guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      state.connectionListenersAttached = false;
      state.connection.rejoinAttempts = 0;
    } else if (state.connection.joinConfig.channelId !== voiceChannel.id) {
      await interaction.editReply({
        content: `Olen juba teises kanalis (${interaction.guild.channels.cache.get(state.connection.joinConfig.channelId)?.name}). Kasuta \`${process.env.PREFIX || '!'}stop\` ja proovi uuesti.`,
        ephemeral: true,
      }).catch(() => { });
      return;
    }
    await entersState(state.connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    if (guildStates.get(guildId) !== state) return; // stopped while connecting
    console.error(`[Radio] Error joining/connecting to voice channel for guild ${guildId}:`, err);
    if (state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      state.connection.destroy();
    }
    guildStates.delete(guildId);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: 'Ei saanud häälekanaliga ühendust luua.', ephemeral: true });
      } else {
        await interaction.editReply({ content: 'Ei saanud häälekanaliga ühendust luua.', ephemeral: true });
      }
    } catch { }
    return;
  }

  if (!isCurrent()) return;

  // Player
  if (state.player && state.currentSourceType && state.currentSourceType !== 'radio') {
    state.player.stop(true);
    state.queue = [];
  }

  state.currentSourceType = 'radio';

  if (!state.player) {
    state.player = createAudioPlayer();
    state.playerListenersAttached = false;
  }

  if (!state.connection.state.subscription || state.connection.state.subscription.player !== state.player) {
    state.connection.subscribe(state.player);
  }

  const streamUrl = channelInfo.url;
  console.log(`[Radio] Attempting to play stream: ${streamUrl} for channel: ${channelInfo.name} (Guild: ${guildId})`);

  let sentMessage;
  try {
    const stationId = rememberStation(channelInfo);
    const controlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('radio_pick_other')
        .setLabel('Vaheta jaama')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`radio_favorite_add:${stationId}`)
        .setLabel('Lisa lemmikuks')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`radio_favorite_remove:${stationId}`)
        .setLabel('Eemalda lemmikutest')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('radio_stop_this')
        .setLabel('Peata')
        .setStyle(ButtonStyle.Danger)
    );
    const playEmbed = new EmbedBuilder()
      .setColor(channelInfo.color || Math.floor(Math.random() * 0xFFFFFF))
      .setTitle('Häälestun Raadiole...')
      .setDescription(`**${channelInfo.name}**`)
      .setThumbnail(channelInfo.logo || null)
      .setFooter({ text: `Häälekanal: ${voiceChannel.name}` });

    sentMessage = await state.textChannel.send({ embeds: [playEmbed], components: [controlRow] });
    if (!isCurrent()) {
      await sentMessage.delete().catch(() => {});
      return;
    }
    state.nowPlayingRadioMsgId = sentMessage.id;
    state.nowPlayingRadioChannel = sentMessage.channel;

    // Shows the current title and updates it as the station changes it.
    let title = null;
    let shownTitle = null;
    let lastUpdateAt = 0;
    let updateTimer = null;
    const showTitle = () => {
      updateTimer = null;
      if (!isCurrent() || state.nowPlayingRadioMsgId !== sentMessage.id || title === shownTitle) return;
      shownTitle = title;
      lastUpdateAt = Date.now();
      playEmbed.setFields(title ? [{ name: 'Praegu eetris', value: escapeMarkdown(title) }] : []);
      sentMessage.edit({ embeds: [playEmbed] }).catch((error) => {
        console.warn(`[Radio] Could not update the title for guild ${guildId}:`, error.message);
      });
    };
    state.onRadioMetadata = (metadata) => {
      title = parseTitle(metadata, channelInfo.name);
      if (updateTimer || title === shownTitle) return;
      updateTimer = setTimeout(showTitle, Math.max(0, lastUpdateAt + TITLE_UPDATE_INTERVAL_MS - Date.now()));
      updateTimer.unref();
    };

    try {
      const resource = await openStation(channelInfo, state.onRadioMetadata);
      if (!isCurrent()) {
        resource.playStream?.destroy();
        await sentMessage.delete().catch(() => {});
        return;
      }

      state.player.play(resource);

      if (typeof process.send === 'function') {
        process.send({
          type: 'playback-started',
          entry: {
            guildId,
            station: state.lastPlayedRadioInfo,
            botInstance: Number(process.env.BOT_INSTANCE_NUMBER || 1),
            voiceChannelId: voiceChannel.id,
            voiceChannelName: voiceChannel.name,
            requestedBy: interaction.user?.id || interaction.member?.user?.id || null,
            source: interaction.dashboardSource === true ? 'web' : 'discord',
          },
        });
      }

      playEmbed
        .setTitle('Mängib Nüüd (Raadio)')
        .setDescription(`**${channelInfo.name}**`);
      sentMessage.edit({ embeds: [playEmbed] }).catch(console.error);

    } catch (err) {
      if (!isCurrent()) {
        await sentMessage.delete().catch(() => {});
        return;
      }
      console.error(`[Radio] Stream error for ${streamUrl}:`, err.message);

      playEmbed
        .setTitle('Jaam ei vasta')
        .setDescription(`Ei saanud ühendust kanaliga **${channelInfo.name}**. Proovi uuesti või vali muu jaam.`);
      sentMessage.edit({
        embeds: [playEmbed],
        components: [buildFailureControls(channelInfo)],
      }).catch(console.error);

      // The previous station must not keep playing under the failed one's message.
      // The message id is kept so the next start or stop removes the message.
      state.currentSourceType = null;
      state.player.stop(true);
    }


  } catch (err) {
    console.error(`[Radio] Error sending message or during stream setup for guild ${guildId}:`, err);
    await interaction.editReply({ content: 'Tekkis ootamatu viga raadio mängimisel.', ephemeral: true }).catch(console.error);
    if (state.nowPlayingRadioMsgId && sentMessage) {
      try { await sentMessage.delete(); } catch { }
      state.nowPlayingRadioMsgId = null;
    }
    if (state.connection && state.connection.state.status !== 'destroyed') state.connection.destroy(); else guildStates.delete(guildId);
  }
}

function buildRadioInterface() {
  const radioKeys = Object.keys(radioChannels).filter(key => key !== 'stop');
  if (radioKeys.length > 25) {
    console.warn("[Radio] Warning: More than 25 radio channels defined. Only the first 25 will be shown.");
  }

  const selectOptions = radioKeys.slice(0, 25).map(key => {
    const station = radioChannels[key];
    return new StringSelectMenuOptionBuilder()
      .setLabel(station.name)
      .setValue(key);
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('radio_select_menu')
    .setPlaceholder('Vali raadiojaam siit...')
    .addOptions(selectOptions);

  const selectRow = new ActionRowBuilder().addComponents(selectMenu);

  const randomButton = new ButtonBuilder()
    .setCustomId('radio_random')
    .setLabel('Juhuslik Jaam')
    .setStyle(ButtonStyle.Primary);

  const stopButton = new ButtonBuilder()
    .setCustomId('radio_stop')
    .setLabel('Peata Esitus')
    .setStyle(ButtonStyle.Danger);

  const backButton = new ButtonBuilder()
    .setCustomId('radio_back_main')
    .setLabel('Tagasi')
    .setStyle(ButtonStyle.Secondary);

  const buttonRow = new ActionRowBuilder().addComponents(randomButton, stopButton, backButton);

  return {
    content: 'Vali raadiojaam menüüst või kasuta nuppe:',
    components: [selectRow, buttonRow],
  };
}

function disableComponents(components) {
  if (!components) return [];
  return components.map(row => {
    const newRow = ActionRowBuilder.from(row);
    newRow.components.forEach(component => {
      if (component.type === ComponentType.StringSelect || component.type === ComponentType.Button) {
        component.setDisabled(true);
      }
    });
    return newRow;
  });
}

module.exports = {
  radioChannels,
  buildFailureControls,
  playAdOverRadio,
  deleteNowPlayingMessage,
  findKnownStation,
  getStreamUrls,
  isHlsStream,
  playRadioStream,
  resumeRadioStream,
  buildRadioInterface,
  disableComponents,
};
