// main.js
require('dotenv').config();
const { installLogger } = require('./logger');
installLogger();

const {
  Client, GatewayIntentBits, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder, Collection
} = require('discord.js');
const {
  getVoiceConnection,
  VoiceConnectionStatus,
  AudioPlayerStatus,
  StreamType,
  createAudioResource,
  entersState
} = require('@discordjs/voice');
const fs = require('fs');
const path = require('path');
const prism = require('prism-media');

const pool = require('./poolClient');
const radio = require('./radio');
const youtube = require('./yt');
const spotify = require('./spotify');
const { addFavorite, listFavorites, removeFavorite } = require('./favorites');
const countries = require('./data/countries');
const { generateDependencyReport } = require('@discordjs/voice');
const { getAvailableStyleChoices } = require('./styleAvailability');

console.log("--- Dependency Report ---");
try { console.log(generateDependencyReport()); } catch (e) { console.log("Failed to generate report", e); }
console.log("-------------------------");

console.log("Attempting to require @snazzah/davey...");
try {
  require('@snazzah/davey');
  console.log("Success: @snazzah/davey loaded.");
} catch (e) {
  console.error("FAIL: Could not load @snazzah/davey:", e);
}

// Force pkg to include these:
try { require('sodium-native'); console.log("sodium-native loaded"); } catch (e) { console.error("sodium-native failed", e); }
const {
  buildMainMenu,
  showMainModeMenu,
  showCountryMenu,
  showStyleMenu,
  buildFavoritesMenu,
  buildHelp,
  showFavoritesMenu
} = require('./ui');

const {
  showStationMenu,
  pickStation,
  playRandomWorld,
} = require('./radioDynamic');

// ----------------------------------------------------------------------

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ],
});

const prefix = process.env.PREFIX || '!';
const token = process.env.TOKEN || process.env.token;
const botInstanceNumber = Number(process.env.BOT_INSTANCE_NUMBER || 1);
const botInstanceCount = Number(process.env.BOT_INSTANCE_COUNT || 1);
const legacyPrefixCommandsEnabled = process.env.LEGACY_PREFIX_COMMANDS !== 'false';
const pendingPoolClaims = new Map();
const announcementFolder = path.join(__dirname, 'audio', 'announcements');
const announcementIntervalMs = Number(process.env.ANNOUNCEMENT_INTERVAL_MS || 3_600_000);
const announcementExtensions = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac']);
const MINUTE_MS = 60_000;
const GUILD_STATE_PRUNE_INTERVAL_MS = 10 * 60_000;
const EMPTY_CHANNEL_DISCONNECT_MS = Number(process.env.EMPTY_CHANNEL_DISCONNECT_MS || 15 * MINUTE_MS);
const parsedRadioResumeAttempts = Number(process.env.RADIO_RESUME_MAX_ATTEMPTS || 3);
const parsedRadioRetryBaseMs = Number(process.env.RADIO_RESUME_RETRY_BASE_MS || 1_000);
const parsedAnnouncementMaxDurationMs = Number(process.env.ANNOUNCEMENT_MAX_DURATION_MS || 120_000);
const parsedRadioStablePlaybackMs = Number(process.env.RADIO_STABLE_PLAYBACK_MS || 30_000);
const parsedRadioRetryMaxMs = Number(process.env.RADIO_RESUME_RETRY_MAX_MS || 30_000);
const RADIO_RESUME_MAX_ATTEMPTS = Number.isFinite(parsedRadioResumeAttempts)
  ? Math.max(1, Math.floor(parsedRadioResumeAttempts))
  : 3;
const RADIO_RESUME_RETRY_BASE_MS = Number.isFinite(parsedRadioRetryBaseMs)
  ? Math.max(0, parsedRadioRetryBaseMs)
  : 1_000;
const ANNOUNCEMENT_MAX_DURATION_MS = Number.isFinite(parsedAnnouncementMaxDurationMs)
  ? Math.max(10_000, parsedAnnouncementMaxDurationMs)
  : 120_000;
const RADIO_STABLE_PLAYBACK_MS = Number.isFinite(parsedRadioStablePlaybackMs)
  ? Math.max(5_000, parsedRadioStablePlaybackMs)
  : 30_000;
const RADIO_RESUME_RETRY_MAX_MS = Number.isFinite(parsedRadioRetryMaxMs)
  ? Math.max(RADIO_RESUME_RETRY_BASE_MS, parsedRadioRetryMaxMs)
  : 30_000;

const UNEXPECTED_ERROR_TEXT = 'Midagi läks valesti. Proovi uuesti.';
const FAVORITES_COMMANDS = new Set([
  'favourites', 'favorites', 'favourite', 'favorite', 'fav', 'favs', 'lemmikud', 'lemmik',
]);
const HELP_COMMANDS = new Set(['abi', 'help']);
const guildStates = new Collection();
const slashCommands = [
  { name: 'stop', description: 'Peata raadio oma häälekanalis' },
  { name: 'lemmikud', description: 'Ava serveri lemmikjaamad' },
  { name: 'abi', description: 'Näita, mida raadiobot oskab' },
  {
    name: 'radio',
    description: 'Ava raadiomenüü või otsi jaama riigi, stiili või nime järgi',
    options: [
      {
        type: 3,
        name: 'country',
        description: 'Riik',
        required: false,
        autocomplete: true,
      },
      {
        type: 3,
        name: 'style',
        description: 'Stiil või žanr, nt rock',
        required: false,
        autocomplete: true,
      },
      {
        type: 3,
        name: 'station',
        description: 'Jaama otsing, nt fallout või raadio 2',
        required: false,
      },
    ],
  },
];

process.on('message', (message) => {
  if (message?.type === 'pool-claim-result') {
    const resolve = pendingPoolClaims.get(message.requestId);
    if (!resolve) return;
    pendingPoolClaims.delete(message.requestId);
    resolve(message);
    return;
  }

  if (message?.type === 'dashboard-status-request') {
    process.send?.({
      type: 'dashboard-status-result',
      requestId: message.requestId,
      instanceNumber: botInstanceNumber,
      status: buildDashboardStatus(),
    });
    return;
  }

  if (message?.type === 'dashboard-command') {
    handleDashboardCommand(message.command)
      .then((result) => process.send?.({
        type: 'dashboard-command-result', requestId: message.requestId, result,
      }))
      .catch((error) => process.send?.({
        type: 'dashboard-command-result', requestId: message.requestId, error: error.message,
      }));
  }
});

function buildDashboardStatus() {
  const guilds = client.guilds.cache.map((guild) => {
    const state = guildStates.get(guild.id);
    const activeChannelId = isConnectionActive(state?.connection)
      ? state.connection.joinConfig?.channelId || null
      : null;
    const activeChannel = activeChannelId ? guild.channels.cache.get(activeChannelId) : null;
    return {
      id: guild.id,
      name: guild.name,
      voiceChannels: guild.channels.cache
        .filter((channel) => channel.isVoiceBased?.())
        .map((channel) => ({ id: channel.id, name: channel.name })),
      session: state && activeChannelId ? {
        voiceChannelId: activeChannelId,
        voiceChannelName: activeChannel?.name || 'Unknown channel',
        listenerCount: activeChannel?.members?.filter((member) => !member.user?.bot).size || 0,
        station: state.lastPlayedRadioInfo ? {
          name: state.lastPlayedRadioInfo.name,
          url: state.lastPlayedRadioInfo.url,
        } : null,
        sourceType: state.currentSourceType,
        playerStatus: state.player?.state?.status || 'idle',
        startedAt: state.radioStartedAt || null,
        failureCount: state.radioFailureCount || 0,
      } : null,
    };
  });

  return {
    instanceNumber: botInstanceNumber,
    online: client.isReady(),
    bot: client.user ? { id: client.user.id, name: client.user.username, avatar: client.user.displayAvatarURL() } : null,
    guilds,
  };
}

async function handleDashboardCommand(command) {
  const guild = client.guilds.cache.get(String(command.guildId));
  if (!guild) throw new Error('Bot is not in that Discord server.');

  if (command.operation === 'play') {
    const voiceChannel = guild.channels.cache.get(String(command.voiceChannelId));
    if (!voiceChannel?.isVoiceBased?.()) throw new Error('Voice channel was not found.');

    const stationName = String(command.station?.name || '').trim().slice(0, 100);
    const stationUrl = String(command.station?.url || '').trim();
    const parsedUrl = new URL(stationUrl);
    if (!stationName || !['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('Invalid station.');
    }

    // Requests forwarded from another bot answer in the channel they came from.
    const preferredTextChannelId = command.textChannelId || process.env.DASHBOARD_TEXT_CHANNEL_ID;
    const configuredTextChannel = preferredTextChannelId
      ? guild.channels.cache.get(preferredTextChannelId)
      : null;
    const textChannel = configuredTextChannel?.send
      ? configuredTextChannel
      : guild.systemChannel?.send
        ? guild.systemChannel
        : guild.channels.cache.find((channel) => channel.isTextBased?.() && typeof channel.send === 'function');
    if (!textChannel) throw new Error('No writable text channel is available for Now Playing messages.');

    const interaction = {
      guild,
      guildId: guild.id,
      channel: textChannel,
      client,
      user: { id: String(command.userId || 'dashboard') },
      member: { user: { id: String(command.userId || 'dashboard') }, voice: { channel: voiceChannel } },
      deferred: true,
      replied: false,
      dashboardSource: command.source !== 'discord',
      followUp: async () => {},
      editReply: async () => {},
    };
    await radio.playRadioStream(interaction, {
      name: stationName,
      url: stationUrl,
      logo: command.station.logo || null,
      color: command.station.color || null,
      fallbackUrls: Array.isArray(command.station.fallbackUrls)
        ? command.station.fallbackUrls.filter((url) => /^https?:\/\//i.test(url))
        : [],
    }, guildStates, { routed: true });
    attachListeners(guild.id);
    const state = guildStates.get(guild.id);
    if (state?.connection?.joinConfig?.channelId !== voiceChannel.id) {
      throw new Error('The bot could not start playback in that channel.');
    }
    return { ok: true, instanceNumber: botInstanceNumber };
  }

  if (command.operation === 'stop') {
    const state = guildStates.get(guild.id);
    if (!state) throw new Error('This bot has no active session in that server.');
    await stopPlayback(guild.id, guildStates, {
      channel: state.textChannel,
      deferred: true,
      replied: false,
      isCommand: () => true,
      editReply: async () => {},
    });
    return { ok: true, instanceNumber: botInstanceNumber };
  }

  throw new Error('Unknown dashboard command.');
}

function getPoolAvailability(guildId, voiceChannelId) {
  const state = guildStates.get(guildId);
  const activeChannelId = state?.connection?.joinConfig?.channelId;
  const hasActiveConnection = state?.connection &&
    state.connection.state?.status !== VoiceConnectionStatus.Destroyed;

  if (hasActiveConnection && activeChannelId === voiceChannelId) return 'same';
  if (hasActiveConnection) return 'busy';
  return 'free';
}

function requestPoolClaim(message) {
  if (botInstanceCount <= 1 || typeof process.send !== 'function') {
    return Promise.resolve({ selected: legacyPrefixCommandsEnabled });
  }

  const requestId = message.id;
  return new Promise((resolve) => {
    const timeoutId = setTimeout(() => {
      pendingPoolClaims.delete(requestId);
      resolve({ selected: botInstanceNumber === 1 });
    }, 3_000);

    pendingPoolClaims.set(requestId, (result) => {
      clearTimeout(timeoutId);
      resolve(result);
    });

    process.send({
      type: 'pool-claim',
      requestId,
      instanceNumber: botInstanceNumber,
      guildId: message.guild.id,
      voiceChannelId: message.member?.voice?.channelId || null,
      availability: getPoolAvailability(message.guild.id, message.member?.voice?.channelId || null),
    });
  });
}

function filterAutocompleteChoices(options, focusedValue, toChoice) {
  const query = String(focusedValue || '').trim().toLowerCase();

  const choices = options
    .map((option) => toChoice(option))
    .filter((choice) => {
      if (!query) return true;
      return choice.name.toLowerCase().includes(query) || choice.value.toLowerCase().includes(query);
    });

  return choices.slice(0, 25);
}

function normalizeCountryText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function resolveCountryCode(input) {
  const normalizedInput = normalizeCountryText(input);
  if (!normalizedInput) {
    return input;
  }

  const aliases = new Map([
    ['us', 'USA'],
    ['usa', 'USA'],
    ['u s a', 'USA'],
    ['america', 'USA'],
    ['united states', 'USA'],
    ['united states of america', 'USA'],
    ['uk', 'G'],
    ['u k', 'G'],
    ['gb', 'G'],
    ['great britain', 'G'],
    ['britain', 'G'],
    ['united kingdom', 'G'],
  ]);

  if (aliases.has(normalizedInput)) {
    return aliases.get(normalizedInput);
  }

  const upperInput = String(input || '').trim().toUpperCase();
  const exactCode = countries.find((country) => country.code.toUpperCase() === upperInput);
  if (exactCode) {
    return exactCode.code;
  }

  const exactName = countries.find((country) => normalizeCountryText(country.name) === normalizedInput);
  if (exactName) {
    return exactName.code;
  }

  const startsWithName = countries.find((country) => normalizeCountryText(country.name).startsWith(normalizedInput));
  if (startsWithName) {
    return startsWithName.code;
  }

  return upperInput;
}

// Earlier versions also registered every command per server, which made Discord
// list each one twice. Removes those copies; the global commands stay.
async function removeGuildSlashCommands(clientInstance) {
  const names = new Set(slashCommands.map((command) => command.name));
  for (const guild of clientInstance.guilds.cache.values()) {
    try {
      const existingCommands = await guild.commands.fetch();
      for (const command of existingCommands.values()) {
        if (names.has(command.name)) await command.delete();
      }
    } catch (error) {
      console.error(`[Slash Commands] Failed to clean up guild ${guild.id}:`, error);
    }
  }
}

async function registerGlobalSlashCommands(clientInstance) {
  try {
    const commands = await clientInstance.application.commands.set(slashCommands);
    const mentions = commands.map((command) => `</${command.name}:${command.id}>`);

    console.log('[Slash Commands] Global commands registered:', mentions.join(' '));
    console.log('[Slash Commands] Add these to the bot profile bio/description for clickable command links:', mentions.join(' '));
    return true;
  } catch (error) {
    console.error('[Slash Commands] Failed to register global commands:', error);
    return false;
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`[Bot ${botInstanceNumber}/${botInstanceCount}] Logged in as ${c.user.tag}!`);
  guildStates.clear();
  if (await registerGlobalSlashCommands(c)) await removeGuildSlashCommands(c);
});

client.on(Events.Error, error => {
  console.error('[Client Error]', error);
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guildId = newState.guild?.id || oldState.guild?.id;
  if (!guildId) return;
  refreshEmptyChannelTimeout(guildId, guildStates);
});

process.on('unhandledRejection', error => {
  console.error('[Unhandled Rejection]', error);
});

process.on('uncaughtException', error => {
  console.error('[Uncaught Exception]', error);
});

// ----------------------------------------------------------------------
// MESSAGE COMMANDS
// ----------------------------------------------------------------------

client.on(Events.MessageCreate, (message) => handleMessage(message).catch(async (error) => {
  console.error('[Command Error]', error);
  await message.reply(UNEXPECTED_ERROR_TEXT).catch(() => {});
}));

async function handleMessage(message) {
  if (message.author.bot || !message.guild) return;
  const directMentionPattern = new RegExp(`^<@!?${client.user.id}>\\s*`);
  const isDirectMention = directMentionPattern.test(message.content);
  const isPrefixCommand = message.content.startsWith(prefix);
  if (!isDirectMention && !isPrefixCommand) return;
  if (!isDirectMention) {
    const claim = await requestPoolClaim(message);
    if (!claim.selected) return;
  }

  let commandText = isDirectMention
    ? message.content.replace(directMentionPattern, '').trim()
    : message.content.slice(prefix.length).trim();
  if (commandText.startsWith(prefix)) commandText = commandText.slice(prefix.length).trim();
  if (!commandText) return;

  const args = commandText.split(/ +/g);
  const command = args.shift().toLowerCase();
  const guildId = message.guild.id;

  // ----- MAIN RADIO ENTRY -----
  if (command === 'raadio' || command === 'radio') {
    await showMainModeMenu(message.channel);
    return;
  }

  // ----- HELP -----
  if (HELP_COMMANDS.has(command)) {
    await message.reply(buildHelp(prefix));
    return;
  }

  // ----- FAVORITES -----
  if (FAVORITES_COMMANDS.has(command)) {
    try {
      await message.reply(buildFavoritesMenu(await listFavorites(guildId)));
    } catch (error) {
      console.error(`[Favorites] Could not list favorites for guild ${guildId}:`, error);
      await message.reply('Lemmikjaamade lugemine ebaõnnestus. Proovi uuesti.').catch(() => {});
    }
    return;
  }

  // ----- YOUTUBE -----
  if (command === 'yt' || command === 'youtube') {
    if (!args.length) {
      return message.reply("Palun sisesta YouTube'i otsingusõna või link.");
    }

    const reservation = await reserveVoiceChannel(message);
    if (!reservation) return;

    const stateForYt = guildStates.get(guildId);
    if (stateForYt && stateForYt.nowPlayingRadioMsgId && stateForYt.textChannel) {
      try {
        const msg = await (stateForYt.nowPlayingRadioChannel || stateForYt.textChannel).messages.fetch(stateForYt.nowPlayingRadioMsgId);
        await msg.delete();
      } catch (e) { }
      stateForYt.nowPlayingRadioMsgId = null;
    }

    try {
      await youtube.playYouTube(message, args, guildStates);
      attachListeners(guildId);
    } finally {
      reservation.release();
    }
    return;
  }

  // ----- SPOTIFY (placeholder) -----
  if (command === 'spotify') {
    const reservation = await reserveVoiceChannel(message);
    if (!reservation) return;
    try {
      await spotify.playSpotify(message, args, guildStates);
      attachListeners(guildId);
    } finally {
      reservation.release();
    }
    return;
  }

  // ----- SKIP -----
  if (command === 'skip') {
    await youtube.skipSong(message, guildStates);
    return;
  }

  // ----- STOP -----
  if (command === 'stop' || command === 'leave') {
    // Mentioning a bot stops that bot. The plain command stops every bot in the
    // caller's voice channel, however it was started.
    if (isDirectMention || !pool.isPooled()) await stopPlayback(guildId, guildStates, message);
    else await message.reply(await stopVoiceChannel(message.member, message.author.id));
    return;
  }

  // ----- QUEUE -----
  if (command === 'queue' || command === 'q') {
    await youtube.showQueue(message, guildStates);
    return;
  }

  if (command === 'announce' || command === 'testannounce' || command === 'reklaam' ) {
    const state = guildStates.get(guildId);
    if (!state || state.currentSourceType !== 'radio') {
      await message.reply('Testteavitus töötab ainult siis, kui raadio juba mängib.');
      return;
    }

    const played = await playAnnouncementClip(guildId, guildStates, { force: true });
    if (played) {
    } else {
      const files = getAnnouncementFiles();
      if (files.length === 0) {
        await message.reply('Kaustas `audio/announcements` ei ole ühtegi toetatud helifaili.');
      } else {
        await message.reply('Teavitust ei saanud mängida. Käivita esmalt raadio ja veendu, et bot on häälekanalis.');
      }
    }
    return;
  }
}

// ----------------------------------------------------------------------
// INTERACTION HANDLER
// ----------------------------------------------------------------------

client.on(Events.InteractionCreate, (interaction) =>
  handleInteraction(interaction).catch((error) => reportInteractionError(interaction, error)));

async function reportInteractionError(interaction, error) {
  console.error('[Interaction Error]', error);
  try {
    if (interaction.isAutocomplete()) {
      if (!interaction.responded) await interaction.respond([]);
    } else if (interaction.isChatInputCommand() && interaction.deferred) {
      await interaction.editReply({ content: UNEXPECTED_ERROR_TEXT, components: [] });
    } else if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content: UNEXPECTED_ERROR_TEXT, flags: 64 });
    } else {
      await interaction.reply({ content: UNEXPECTED_ERROR_TEXT, flags: 64 });
    }
  } catch (replyError) {
    console.error('[Interaction Error] Could not notify the user:', replyError.message);
  }
}

async function handleInteraction(interaction) {
  if (!interaction.guildId || !interaction.channel) return;

  const guildId = interaction.guildId;

  if (interaction.isAutocomplete() && interaction.commandName === 'radio') {
    const focused = interaction.options.getFocused(true);

    if (focused.name === 'country') {
      const choices = filterAutocompleteChoices(
        countries,
        focused.value,
        (country) => ({
          name: String(country.name),
          value: String(country.code),
        })
      );
      await interaction.respond(choices);
      return;
    }

    if (focused.name === 'style') {
      const country = resolveCountryCode(interaction.options.getString('country'));
      if (!country) {
        await interaction.respond([]);
        return;
      }

      const choices = await getAvailableStyleChoices(country, {
        limit: 25,
        query: focused.value,
        includeRandom: true,
        maxProbes: 8,
      });

      await interaction.respond(
        choices.map((choice) => ({
          name: choice.label,
          value: choice.value,
        }))
      );
      return;
    }
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'stop') {
    if (pool.isPooled()) {
      await interaction.deferReply();
      await interaction.editReply(await stopVoiceChannel(interaction.member, interaction.user.id));
    } else {
      await stopPlayback(guildId, guildStates, interaction);
    }
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'lemmikud') {
    await interaction.deferReply({ flags: 64 });
    await interaction.editReply(buildFavoritesMenu(await listFavorites(guildId)));
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'abi') {
    await interaction.reply({ ...buildHelp(prefix), flags: 64 });
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'radio') {
    const countryInput = interaction.options.getString('country');
    const style = interaction.options.getString('style') || '';
    const stationSearch = interaction.options.getString('station') || '';

    if (!countryInput) {
      await interaction.reply(style || stationSearch
        ? { content: 'Otsimiseks vali ka riik. Ilma valikuteta avab `/radio` menüü.', flags: 64 }
        : { ...buildMainMenu(), flags: 64 });
      return;
    }

    const country = resolveCountryCode(countryInput);

    if (!countries.some((item) => item.code === country)) {
      await interaction.reply({
        content: `Riiki **${country}** ei leitud. Vali riik pakutud nimekirjast.`,
        flags: 64,
      });
      return;
    }

    if (!style && !stationSearch) {
      await interaction.deferReply({ flags: 64 });
      await showStyleMenu(interaction, country);
      return;
    }

    await showStationMenu(interaction, country, style, guildStates, { stationSearch });
    return;
  }

  // STRING SELECT MENUS
  if (interaction.isStringSelectMenu()) {
    const customId = interaction.customId;

    // --- MODE SELECT ---
    if (customId === 'radio_mode') {
      const mode = interaction.values[0];

      // RANDOM WORLD
      if (mode === 'random_world') {
        await playRandomWorld(interaction, guildStates);
        attachListeners(guildId);

        // A private menu stays usable, so only the public one is posted again.
        if (!interaction.message.flags?.has(64)) await showMainModeMenu(interaction.channel);
        return;
      }

      // COUNTRY + STYLE FLOW
      if (mode === 'country_style') {
        await showCountryMenu(interaction);
        return;
      }

      // ESTONIAN STATIC
      if (mode === 'estonian') {
        await interaction.update(radio.buildRadioInterface());
        return;
      }

      if (mode === 'favorites') {
        await interaction.deferUpdate();
        try {
          const favorites = await listFavorites(guildId);
          await showFavoritesMenu(interaction, favorites);
        } catch (error) {
          console.error(`[Favorites] Could not list favorites for guild ${guildId}:`, error);
          await interaction.editReply({
            content: 'Lemmikjaamade lugemine ebaõnnestus. Proovi uuesti.',
            components: [],
          });
        }
        return;
      }
    }

    // --- COUNTRY SELECT ---
    if (customId === 'radio_country') {
      const country = interaction.values[0];
      await showStyleMenu(interaction, country);
      return;
    }

    // --- STYLE SELECT ---
    if (customId.startsWith('radio_style:')) {
      const country = customId.split(':')[1];
      const style = interaction.values[0];

      await showStationMenu(interaction, country, style, guildStates);
      return;
    }

    // --- STATION SELECT ---
    if (customId === 'radio_station_pick') {
      await pickStation(interaction, guildStates);
      attachListeners(guildId);

      // PERSISTENCE: Do NOT go back to main menu.
      // await showMainModeMenu(interaction.channel);
      return;
    }

    if (customId === 'radio_favorite_pick') {
      await interaction.deferUpdate();
      try {
        const favorites = await listFavorites(guildId);
        const favorite = favorites.find((item) => item.id === interaction.values[0]);
        if (!favorite) {
          await interaction.followUp({
            content: 'Seda lemmikjaama enam ei leitud. Ava lemmikute menüü uuesti.',
            ephemeral: true,
          });
          return;
        }

        await radio.playRadioStream(interaction, favorite, guildStates);
        attachListeners(guildId);
      } catch (error) {
        console.error(`[Favorites] Could not play favorite for guild ${guildId}:`, error);
        await interaction.followUp({ content: 'Lemmikjaama käivitamine ebaõnnestus.', ephemeral: true });
      }
      return;
    }

    // --- ESTONIAN STATIC MENU ---
    if (customId === 'radio_select_menu') {
      const selectedChannelKey = interaction.values[0];

      if (radio.radioChannels[selectedChannelKey]) {
        // Immediate defer to prevent timeout
        await interaction.deferUpdate();

        await radio.playRadioStream(interaction, selectedChannelKey, guildStates);
        attachListeners(guildId);

        // PERSISTENCE: keeping the menu active, so user can pick another one.
        // DO NOT call showMainModeMenu(interaction.channel);
        return;
      }
    }
  }

  // BUTTONS (STATIC INTERFACE)
  if (interaction.isButton()) {
    const id = interaction.customId;

    // --- BACK NAVIGATION ---
    if (id === 'radio_back_main') {
      // Pass interaction so it can update directly without deferring first if possible
      // or handle it if we passed it.
      await showMainModeMenu(interaction.channel, interaction);
      return;
    }

    if (id === 'radio_back_country') {
      // Back to Country request
      await showCountryMenu(interaction);
      return;
    }

    if (id.startsWith('radio_back_style:')) {
      const countryCode = id.split(':')[1];
      await showStyleMenu(interaction, countryCode);
      return;
    }


    if (id.startsWith('radio_retry:')) {
      await interaction.deferUpdate();
      const station = await resolveMessageStation(interaction, id.split(':')[1]);
      if (!station) {
        await interaction.followUp({ content: 'Selle jaama info pole enam saadaval. Vali jaam uuesti.', flags: 64 });
        return;
      }
      if (interaction.member?.voice?.channel) await interaction.message.delete().catch(() => {});
      await radio.playRadioStream(interaction, station, guildStates);
      attachListeners(guildId);
      return;
    }

    // On Now Playing and failure messages: a menu only the clicker sees.
    if (id === 'radio_pick_other') {
      await interaction.reply({ ...buildMainMenu(), flags: 64 });
      return;
    }

    // Stop button on a Now Playing message: stops the bot that posted it.
    if (id === 'radio_stop_this') {
      await stopPlayback(guildId, guildStates, interaction);
      return;
    }

    // Stop button on the station menu: another bot may be playing the radio.
    if (id === 'radio_stop') {
      if (pool.isPooled()) {
        await interaction.deferReply();
        await interaction.editReply(await stopVoiceChannel(interaction.member, interaction.user.id));
      } else {
        await stopPlayback(guildId, guildStates, interaction);
      }
      // PERSISTENCE: Do NOT disable components. Let user play again.
      // try {
      //   await interaction.message.edit({
      //     components: radio.disableComponents(interaction.message.components)
      //   });
      // } catch (e) {}

      // Do NOT go back to main menu automatically
      // await showMainModeMenu(interaction.channel);
      return;
    }

    const [favoriteAction, stationId] = id.split(':');
    if (favoriteAction === 'radio_favorite_add' || favoriteAction === 'radio_favorite_remove') {
      await interaction.deferReply({ flags: 64 });
      const station = await resolveMessageStation(interaction, stationId);
      if (!station?.url) {
        await interaction.editReply('Selle jaama info pole enam saadaval. Käivita jaam uuesti.');
        return;
      }

      try {
        if (favoriteAction === 'radio_favorite_add') {
          const result = await addFavorite(guildId, station, interaction.user.id);
          await interaction.editReply(result.added
            ? `Lisasin **${result.favorite.name}** serveri lemmikutesse (${result.count}/25).`
            : `**${result.favorite.name}** on juba serveri lemmikutes.`);
        } else {
          const result = await removeFavorite(guildId, station.url);
          await interaction.editReply(result.removed
            ? `Eemaldasin **${result.favorite.name}** serveri lemmikutest.`
            : 'See jaam ei olnud serveri lemmikutes.');
        }
      } catch (error) {
        console.error(`[Favorites] Update failed for guild ${guildId}:`, error);
        await interaction.editReply(`Lemmikute muutmine ebaõnnestus: ${error.message}`);
      }
      return;
    }

    if (id === 'radio_random') {
      const radioKeys = Object.keys(radio.radioChannels).filter(k => k !== 'stop');

      if (radioKeys.length > 0) {
        const key = radioKeys[Math.floor(Math.random() * radioKeys.length)];
        await interaction.deferUpdate();
        await radio.playRadioStream(interaction, key, guildStates);
        attachListeners(guildId);

        // PERSISTENCE: Keep menu active
        return;
      }
    }
  }
}

// ----------------------------------------------------------------------
// SHARED LISTENER ATTACHMENT
// ----------------------------------------------------------------------

// Keeps YouTube and Spotify from joining a channel where another bot plays.
async function reserveVoiceChannel(message) {
  const voiceChannelId = message.member?.voice?.channelId;
  if (!pool.isPooled() || !voiceChannelId) return { release() {} };

  let reservation;
  try {
    reservation = await pool.reserve(message.guild.id, voiceChannelId);
  } catch (error) {
    console.error(`[Bot Pool] Could not reserve a voice channel in guild ${message.guild.id}:`, error);
    await message.reply('Esituse käivitamine ebaõnnestus. Proovi uuesti.');
    return null;
  }

  if (!reservation) {
    await message.reply('Kõik raadiobotid on selles serveris juba kasutusel. Peata üks neist või proovi hiljem.');
    return null;
  }
  if (reservation.instanceNumber !== botInstanceNumber) {
    pool.release(reservation.leaseId);
    await message.reply(`Selles häälekanalis kasuta botti **${reservation.botName}** või käsku ilma boti mainimiseta.`);
    return null;
  }
  return { release: () => pool.release(reservation.leaseId) };
}

async function stopVoiceChannel(member, userId) {
  try {
    const result = await pool.stop(member.guild.id, member.voice?.channelId || null, userId);
    if (result.failed) return 'Raadio peatamine ebaõnnestus. Proovi uuesti.';
    if (result.stopped > 1) return `Peatasin ${result.stopped} raadiobotti.`;
    if (result.stopped === 1) return 'Taasesitus peatatud ja ühendus katkestatud.';
    if (result.reason === 'multiple-channels') {
      return 'Raadio mängib mitmes häälekanalis. Liitu kanaliga, mida soovid peatada, ja proovi uuesti.';
    }
    if (result.reason === 'other-channel') return 'Sinu häälekanalis ei mängi ükski raadiobot.';
    return 'Midagi polnud mängimas.';
  } catch (error) {
    console.error(`[Stop] Pool stop failed for guild ${member.guild.id}:`, error);
    return 'Raadio peatamine ebaõnnestus. Proovi uuesti.';
  }
}

// Finds the station a Now Playing message is about, also after a bot restart.
// Buttons sent before station ids existed are matched by the name in the message.
async function resolveMessageStation(interaction, stationId) {
  const name = interaction.message.embeds[0]?.description?.match(/\*\*(.+?)\*\*/)?.[1] || null;
  if (!stationId && !name) return null;

  const query = { stationId: stationId || null, name };
  const known = radio.findKnownStation(query);
  if (known) return known;

  try {
    if (pool.isPooled()) return await pool.findStation(interaction.guildId, query);
    const favorites = await listFavorites(interaction.guildId);
    return favorites.find((item) => (stationId ? item.id === stationId : item.name === name)) || null;
  } catch (error) {
    console.error(`[Favorites] Station lookup failed for guild ${interaction.guildId}:`, error);
    return null;
  }
}

function attachListeners(guildId) {
  pruneGuildStates(guildStates);
  const state = guildStates.get(guildId);
  // No connection means another bot took the request and this one is idle.
  if (!state?.connection) return;

  if (state.connection && !state.connectionListenersAttached) {
    setupGuildConnectionListeners(guildId, guildStates);
    state.connectionListenersAttached = true;
  }

  if (state.player && !state.playerListenersAttached) {
    setupGuildPlayerListeners(guildId, guildStates);
    state.playerListenersAttached = true;
  }

  ensureAnnouncementScheduler(guildId, guildStates);
  refreshEmptyChannelTimeout(guildId, guildStates);
  // Nothing started playing: leave after a while instead of staying silently.
  if (!state.currentSourceType) setInactivityTimeout(guildId, guildStates);
}

function isConnectionActive(connection) {
  if (!connection) return false;
  return connection.state.status !== VoiceConnectionStatus.Destroyed;
}

function isPlayerActive(player, currentSourceType) {
  if (!player) return false;
  if (currentSourceType === 'radio' || currentSourceType === 'announcement') {
    return true;
  }

  return player.state.status !== AudioPlayerStatus.Idle;
}

function isGuildStateDisposable(state) {
  if (!state) return true;
  if (isConnectionActive(state.connection)) return false;
  if (isPlayerActive(state.player, state.currentSourceType)) return false;
  if (state.announcementIntervalId) return false;
  if (state.timeoutId) return false;
  if (state.emptyChannelTimeoutId) return false;
  if (state.isAnnouncementPlaying) return false;
  if (state.resumeRadioAfterAnnouncement) return false;
  if (state.queue?.length) return false;
  if (state.currentSourceType) return false;
  // Station lists stay usable while another bot plays the picks.
  for (const search of state.stationSearches?.values() || []) {
    if (search.expiresAt > Date.now()) return false;
  }
  return true;
}

function getVoiceChannelForState(guildId, states) {
  const state = states.get(guildId);
  const channelId = state?.connection?.joinConfig?.channelId;
  if (!channelId) return null;

  const guild = client.guilds.cache.get(guildId);
  const channel = guild?.channels?.cache?.get(channelId);
  return channel?.isVoiceBased?.() ? channel : null;
}

function getHumanListenerCount(guildId, states) {
  const voiceChannel = getVoiceChannelForState(guildId, states);
  if (!voiceChannel) return 0;
  return voiceChannel.members.filter((member) => !member.user?.bot).size;
}

function clearEmptyChannelTimeout(state) {
  if (!state?.emptyChannelTimeoutId) return;
  clearTimeout(state.emptyChannelTimeoutId);
  state.emptyChannelTimeoutId = null;
}

function refreshEmptyChannelTimeout(guildId, states) {
  const state = states.get(guildId);
  if (!state) return;

  if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
    clearEmptyChannelTimeout(state);
    return;
  }

  if (getHumanListenerCount(guildId, states) > 0) {
    clearEmptyChannelTimeout(state);
    return;
  }

  if (state.emptyChannelTimeoutId) return;

  state.emptyChannelTimeoutId = setTimeout(() => {
    const currentState = states.get(guildId);
    if (!currentState) return;
    currentState.emptyChannelTimeoutId = null;

    if (!currentState.connection || currentState.connection.state.status === VoiceConnectionStatus.Destroyed) {
      return;
    }

    if (getHumanListenerCount(guildId, states) > 0) {
      return;
    }

    try {
      currentState.connection.destroy();
    } catch (_) {}
    states.delete(guildId);
  }, EMPTY_CHANNEL_DISCONNECT_MS);
}

function pruneGuildStates(states) {
  for (const [guildId, state] of states.entries()) {
    if (isGuildStateDisposable(state)) {
      states.delete(guildId);
    }
  }
}

function getAnnouncementFiles() {
  try {
    return fs.readdirSync(announcementFolder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && announcementExtensions.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => path.join(announcementFolder, entry.name));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[Announcements] Failed to read announcement folder:', error.message);
    }
    return [];
  }
}

function clearAnnouncementScheduler(state) {
  if (state?.announcementIntervalId) {
    clearTimeout(state.announcementIntervalId);
    state.announcementIntervalId = null;
  }
}

function clearAnnouncementWatchdog(state) {
  if (state?.announcementWatchdogId) {
    clearTimeout(state.announcementWatchdogId);
    state.announcementWatchdogId = null;
  }
}

function clearRadioRecovery(state) {
  if (state?.radioRecoveryTimer) {
    clearTimeout(state.radioRecoveryTimer);
    state.radioRecoveryTimer = null;
  }
}

async function resumeRadioWithRetry(guildId, states, reason) {
  const state = states.get(guildId);
  if (!state) return false;

  if (state.radioResumePromise) {
    return state.radioResumePromise;
  }

  const expectedPlaybackGeneration = state.radioPlaybackGeneration || 0;
  const resumePromise = (async () => {
    const currentState = states.get(guildId);
    if (!currentState ||
        !currentState.connection ||
        currentState.connection.state.status === VoiceConnectionStatus.Destroyed) {
      return false;
    }

    if (currentState.radioPlaybackGeneration !== expectedPlaybackGeneration) {
      return currentState.currentSourceType === 'radio' &&
        currentState.player?.state?.status !== AudioPlayerStatus.Idle;
    }

    console.log(`[Radio Recovery] Guild ${guildId}: ${reason}`);
    return radio.resumeRadioStream(guildId, states, { expectedPlaybackGeneration });
  })();

  state.radioResumePromise = resumePromise;

  try {
    return await resumePromise;
  } finally {
    const currentState = states.get(guildId);
    if (currentState?.radioResumePromise === resumePromise) {
      currentState.radioResumePromise = null;
    }
  }
}

function recoverRadioOrStartInactivityTimer(guildId, states, reason, options = {}) {
  const state = states.get(guildId);
  if (!state || state.radioRecoveryTimer || state.radioResumePromise) return;

  const countFailure = options.countFailure !== false;
  if (countFailure) {
    const playbackDuration = state.radioStartedAt ? Date.now() - state.radioStartedAt : 0;
    if (playbackDuration >= RADIO_STABLE_PLAYBACK_MS) state.radioFailureCount = 0;
    state.radioFailureCount = (state.radioFailureCount || 0) + 1;
    state.radioStartedAt = null;
  }

  const failureCount = state.radioFailureCount || 0;
  if (countFailure && failureCount > RADIO_RESUME_MAX_ATTEMPTS) {
    console.error(
      `[Radio Recovery] Guild ${guildId}: circuit breaker opened after ${RADIO_RESUME_MAX_ATTEMPTS} retries`
    );
    state.currentSourceType = null;
    if (state.radioFailureNoticeGeneration !== state.radioPlaybackGeneration) {
      state.radioFailureNoticeGeneration = state.radioPlaybackGeneration;
      state.textChannel?.send(
        {
          content: `Raadiojaam **${state.lastPlayedRadioInfo?.name || 'tundmatu'}** katkes korduvalt ja ei tulnud ${RADIO_RESUME_MAX_ATTEMPTS} katsega tagasi.`,
          components: state.lastPlayedRadioInfo ? [radio.buildFailureControls(state.lastPlayedRadioInfo)] : [],
        }
      ).catch(() => {});
    }
    setInactivityTimeout(guildId, states);
    return;
  }

  const delayMs = countFailure
    ? Math.min(RADIO_RESUME_RETRY_MAX_MS, RADIO_RESUME_RETRY_BASE_MS * (2 ** Math.max(0, failureCount - 1)))
    : 0;

  console.log(
    `[Radio Recovery] Guild ${guildId}: scheduling ${countFailure ? `retry ${failureCount}/${RADIO_RESUME_MAX_ATTEMPTS}` : 'resume'} in ${delayMs}ms`
  );

  state.radioRecoveryTimer = setTimeout(() => {
    const currentState = states.get(guildId);
    if (!currentState) return;
    currentState.radioRecoveryTimer = null;

    resumeRadioWithRetry(guildId, states, reason)
      .then((resumed) => {
        if (!resumed) recoverRadioOrStartInactivityTimer(guildId, states, 'resume failed');
      })
      .catch((error) => {
        console.error(`[Radio Recovery] Unexpected failure for guild ${guildId}:`, error);
        recoverRadioOrStartInactivityTimer(guildId, states, 'resume failed');
      });
  }, delayMs);
}

function getAlignedAnnouncementDelayMs(intervalMs, now = new Date()) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return null;
  }

  if (intervalMs % MINUTE_MS !== 0) {
    return intervalMs;
  }

  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const elapsedTodayMs = now.getTime() - midnight.getTime();
  const remainder = elapsedTodayMs % intervalMs;
  let delayMs = remainder === 0 ? intervalMs : intervalMs - remainder;
  if (delayMs <= 0) {
    delayMs = intervalMs;
  }

  return delayMs;
}

function scheduleNextAnnouncement(guildId, states) {
  const state = states.get(guildId);
  if (!state) return;
  if (!Number.isFinite(announcementIntervalMs) || announcementIntervalMs <= 0) return;

  clearAnnouncementScheduler(state);

  const delayMs = getAlignedAnnouncementDelayMs(announcementIntervalMs);
  if (!Number.isFinite(delayMs) || delayMs <= 0) return;

  state.nextAnnouncementAt = Date.now() + delayMs;
  state.announcementIntervalId = setTimeout(() => {
    playAnnouncementClip(guildId, states).catch((error) => {
      console.error(`[Announcements] Failed for guild ${guildId}:`, error);
    }).finally(() => {
      scheduleNextAnnouncement(guildId, states);
    });
  }, delayMs);
}

function ensureAnnouncementScheduler(guildId, states) {
  const state = states.get(guildId);
  if (!state) return;
  if (!Number.isFinite(announcementIntervalMs) || announcementIntervalMs <= 0) return;
  if (state.announcementIntervalId) return;

  scheduleNextAnnouncement(guildId, states);
}

async function playAnnouncementClip(guildId, states, options = {}) {
  const { force = false } = options;
  const state = states.get(guildId);
  if (!state) return false;
  if (state.isAnnouncementPlaying) return false;
  if (!force && state.currentSourceType !== 'radio') return false;
  if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) return false;
  if (!state.player) return false;

  const files = getAnnouncementFiles();
  if (files.length === 0) return false;

  const filePath = files[Math.floor(Math.random() * files.length)];
  const fileName = path.basename(filePath);
  const ffmpegStream = new prism.FFmpeg({
    args: [
      '-analyzeduration', '0',
      '-loglevel', '0',
      '-i', filePath,
      '-map_metadata', '-1',
      '-c:a', 'libopus',
      '-ar', '48000',
      '-ac', '2',
      '-f', 'ogg',
    ],
  });
  const resource = createAudioResource(ffmpegStream, { inputType: StreamType.OggOpus });

  state.isAnnouncementPlaying = true;
  state.resumeRadioAfterAnnouncement = state.currentSourceType === 'radio' &&
    Boolean(state.lastPlayedRadioInfo || state.lastPlayedRadioKey);
  state.currentSourceType = 'announcement';
  clearTimeout(state.timeoutId);
  clearAnnouncementWatchdog(state);

  console.log(`[Announcements] Starting ${fileName} for guild ${guildId}`);
  state.player.play(resource);
  state.announcementWatchdogId = setTimeout(() => {
    const currentState = states.get(guildId);
    if (!currentState ||
        currentState.currentSourceType !== 'announcement' ||
        !currentState.isAnnouncementPlaying) {
      return;
    }

    console.error(
      `[Announcements] Watchdog stopped ${fileName} after ${ANNOUNCEMENT_MAX_DURATION_MS}ms ` +
      `(guild ${guildId})`
    );
    currentState.player?.stop(true);
  }, ANNOUNCEMENT_MAX_DURATION_MS);
  return true;
}

// ----------------------------------------------------------------------
// STOP PLAYBACK  (unchanged from your original)
// ----------------------------------------------------------------------

async function stopPlayback(guildId, states, context) {
  const state = states.get(guildId);
  let replyContent = 'Midagi polnud mängimas.';
  let useEphemeral = false;

  const isInteraction = context?.isButton?.() ||
    context?.isCommand?.() ||
    context?.isContextMenuCommand?.() ||
    context?.isStringSelectMenu?.();

  const replyChannel = context?.channel;

  if (isInteraction && !context.deferred && !context.replied) {
    await context.deferReply({ ephemeral: false }).catch(console.error);
    useEphemeral = false;
  } else if (isInteraction) {
    useEphemeral = context.ephemeral ?? false;
  }

  const nowPlayingChannel = state?.nowPlayingRadioChannel || replyChannel;
  if (state && state.nowPlayingRadioMsgId && nowPlayingChannel) {
    try {
      const msgToDelete = await nowPlayingChannel.messages.fetch(state.nowPlayingRadioMsgId);
      await msgToDelete.delete();
      console.log(`[Stop] Deleted Now Playing radio message ${state.nowPlayingRadioMsgId}`);
      state.nowPlayingRadioMsgId = null;
    } catch (error) {
      if (error.code !== 10008) {
        console.warn(`[Stop] Could not delete Now Playing radio message ${state.nowPlayingRadioMsgId}:`, error.message);
      }
      state.nowPlayingRadioMsgId = null;
    }
  }

  if (state) {
    // Cancels a station that is still connecting or loading.
    state.radioPlaybackGeneration = (state.radioPlaybackGeneration || 0) + 1;
    clearAnnouncementScheduler(state);
    clearAnnouncementWatchdog(state);
    clearRadioRecovery(state);
    clearTimeout(state.timeoutId);
    clearEmptyChannelTimeout(state);
    state.isAnnouncementPlaying = false;
    state.resumeRadioAfterAnnouncement = false;
    state.currentSourceType = null;
    let playerStopped = false;
    if (state.player) {
      if (state.player.state.status !== AudioPlayerStatus.Idle) {
        state.player.stop(true);
        console.log(`[Stop] Stopped player for guild ${guildId}`);
        playerStopped = true;
      }
    }

    let connectionDestroyed = false;
    if (state.connection) {
      if (state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        state.connection.destroy();
        console.log(`[Stop] Destroyed connection for guild ${guildId}`);
        connectionDestroyed = true;
      } else {
        states.delete(guildId);
        console.log(`[Stop] Removed lingering state for already destroyed connection (Guild: ${guildId})`);
      }
    } else {
      states.delete(guildId);
      console.log(`[Stop] Removed state without connection (Guild: ${guildId})`);
    }

    clearTimeout(state.timeoutId);
    if (states.get(guildId) === state) states.delete(guildId);

    if (playerStopped && connectionDestroyed) {
      replyContent = 'Taasesitus peatatud ja ühendus katkestatud.';
    } else if (playerStopped) {
      replyContent = 'Taasesitus peatatud.';
    } else if (connectionDestroyed) {
      replyContent = 'Ühendus katkestatud.';
    } else {
      replyContent = 'Midagi aktiivset polnud, mida peatada (kuid state leiti ja puhastati).';
    }

  } else {
    const connection = getVoiceConnection(guildId);
    if (connection) {
      connection.destroy();
      replyContent = 'Ühendus katkestatud (state puudus).';
      console.log(`[Stop] Destroyed connection without state (Guild: ${guildId})`);
    } else {
      replyContent = 'Midagi polnud mängimas ega ühendatud.';
    }
  }

  try {
    if (isInteraction) {
      if (context.deferred || context.replied) {
        await context.editReply({ content: replyContent, components: [] });
      } else {
        await context.reply({ content: replyContent, ephemeral: useEphemeral });
      }
    } else if (replyChannel) {
      await replyChannel.send(replyContent);
    }
  } catch (error) {
    console.error(`[Stop] Failed to send confirmation reply for guild ${guildId}:`, error);
    if (replyChannel && !isInteraction) {
      await replyChannel.send(replyContent + " (Vastus ebaõnnestus)").catch(console.error);
    }
  }
}


function setupGuildPlayerListeners(guildId, states) {
  const state = states.get(guildId);
  if (!state || !state.player) return;

  state.player.removeAllListeners(AudioPlayerStatus.Idle);
  state.player.removeAllListeners('error');
  state.player.removeAllListeners(AudioPlayerStatus.Playing);
  state.player.removeAllListeners('stateChange');

  state.player.on(AudioPlayerStatus.Idle, (oldState) => {
    const currentState = states.get(guildId);
    if (!currentState) return;

    const endedSourceType = currentState.currentSourceType;
    console.log(
      `[Player] Guild ${guildId}: ${endedSourceType || 'unknown'} entered Idle from ${oldState.status}`
    );

    if (endedSourceType === 'announcement') {
      clearAnnouncementWatchdog(currentState);
      currentState.isAnnouncementPlaying = false;
      const shouldResumeRadio = currentState.resumeRadioAfterAnnouncement;
      currentState.resumeRadioAfterAnnouncement = false;

      if (shouldResumeRadio) {
        recoverRadioOrStartInactivityTimer(guildId, states, 'announcement ended', { countFailure: false });
        return;
      }
    }

    if (endedSourceType === 'radio') {
      recoverRadioOrStartInactivityTimer(guildId, states, 'radio stream ended');
      return;
    }

    if (endedSourceType === 'youtube') {
      if (currentState.queue?.length > 0) {
        currentState.queue.shift();
      }

      if (currentState.queue?.length > 0) {
        youtube.playFromQueue(guildId, states);
      } else {
        currentState.currentSourceType = null;
        setInactivityTimeout(guildId, states);
      }
    } else {
      currentState.currentSourceType = null;
      setInactivityTimeout(guildId, states);
    }
  });

  state.player.on('error', (err) => {
    const currentState = states.get(guildId);
    if (!currentState) return;

    const failedSourceType = currentState.currentSourceType;
    console.error(`[Player Error] Guild ${guildId} (${failedSourceType || 'unknown'}):`, err);

    if (failedSourceType === 'announcement') {
      clearAnnouncementWatchdog(currentState);
      currentState.isAnnouncementPlaying = false;
      if (currentState.resumeRadioAfterAnnouncement) {
        recoverRadioOrStartInactivityTimer(guildId, states, 'announcement player error', { countFailure: false });
        return;
      }
    }

    if (failedSourceType === 'radio') {
      recoverRadioOrStartInactivityTimer(guildId, states, 'radio player error');
      return;
    }

    if (currentState.connection && currentState.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      currentState.connection.destroy();
    }
    states.delete(guildId);
  });

  state.player.on(AudioPlayerStatus.Playing, () => {
    const currentState = states.get(guildId);
    if (currentState) {
      clearTimeout(currentState.timeoutId);
      if (currentState.currentSourceType === 'radio') currentState.radioStartedAt = Date.now();
      console.log(`[Player] Guild ${guildId}: playing ${currentState.currentSourceType || 'unknown'} source`);
    }
  });

  state.player.on('stateChange', (oldState, newState) => {
    if (oldState.status !== newState.status) {
      console.log(
        `[Player State] Guild ${guildId}: ${oldState.status} -> ${newState.status}`
      );
    }
  });
}

function setupGuildConnectionListeners(guildId, states) {
  const state = states.get(guildId);
  if (!state || !state.connection) return;

  state.connection.removeAllListeners(VoiceConnectionStatus.Disconnected);
  state.connection.removeAllListeners(VoiceConnectionStatus.Destroyed);

  state.connection.on(VoiceConnectionStatus.Disconnected, async () => {
    const current = states.get(guildId);
    if (!current) return;

    try {
      await entersState(current.connection, VoiceConnectionStatus.Connecting, 5000);
      await entersState(current.connection, VoiceConnectionStatus.Ready, 15000);
    } catch {
      if (current.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        current.connection.destroy();
      }
    }
  });

  state.connection.on(VoiceConnectionStatus.Destroyed, () => {
    const current = states.get(guildId);
    if (!current) return;

    if (current.player) current.player.stop(true);
    clearAnnouncementScheduler(current);
    clearAnnouncementWatchdog(current);
    clearRadioRecovery(current);
    clearTimeout(current.timeoutId);
    clearEmptyChannelTimeout(current);

    states.delete(guildId);
  });
}

function setInactivityTimeout(guildId, states) {
  const state = states.get(guildId);
  if (!state) return;

  clearTimeout(state.timeoutId);

  state.timeoutId = setTimeout(() => {
    const currentState = states.get(guildId);
    if (!currentState) return;

    if (currentState.connection && currentState.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      currentState.textChannel?.send("Lahkusin häälekanalist passiivsuse tõttu.");
      currentState.connection.destroy();
    }

    states.delete(guildId);
  }, 300_000); // 5 min
}

let isShuttingDown = false;
function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${signal}: Cleaning up connections...`);
  guildStates.forEach((state, guildId) => {
    clearAnnouncementScheduler(state);
    clearAnnouncementWatchdog(state);
    clearRadioRecovery(state);
    clearEmptyChannelTimeout(state);
    if (state.connection && state.connection.state.status !== 'destroyed') {
      state.connection.destroy();
    }
  });
  client.destroy();
  console.log("Client destroyed. Exiting.");
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

setInterval(() => {
  pruneGuildStates(guildStates);
}, GUILD_STATE_PRUNE_INTERVAL_MS);

process.on('exit', (code) => {
  console.log(`Process exited with code: ${code}`);
});

if (!token) {
  console.error('Discord bot token is missing. Set TOKEN in the environment.');
  process.exitCode = 1;
} else {
  client.login(token);
}
