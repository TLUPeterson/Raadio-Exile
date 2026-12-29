const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} = require('discord.js');

const countries = require('./data/countries');
const { fmstream } = require('./fmstream');
const { getAvailableStyleChoices } = require('./styleAvailability');

const menuMessages = new Map();
const MENU_MESSAGE_TTL_MS = 6 * 60 * 60 * 1000;
const FEATURED_COUNTRY_CODES = [
  'EST',
  'USA',
  'FIN',
  'AFG',
  'AUS',
  'COD',
  'F',
  'D',
  'IND',
  'IRN',
  'IRQ',
  'IRL',
  'ISR',
  'I',
  'JMC',
  'J',
  'KRE',
  'KOR',
  'LAO',
  'S',
  'UGA',
  'UKR',
  'UAE',
  'G',
];

function pruneMenuMessages() {
  const now = Date.now();
  for (const [channelId, entry] of menuMessages.entries()) {
    if (!entry || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
      menuMessages.delete(channelId);
    }
  }
}

function getFeaturedCountries() {
  const countryByCode = new Map(countries.map((country) => [country.code, country]));
  return FEATURED_COUNTRY_CODES
    .map((code) => countryByCode.get(code))
    .filter(Boolean);
}

function getCountryName(countryCode) {
  return countries.find((country) => country.code === countryCode)?.name || countryCode;
}

function buildMainMenu() {
  const modeMenu = new StringSelectMenuBuilder()
    .setCustomId('radio_mode')
    .setPlaceholder('Vali kuidas raadiot valida')
    .addOptions([
      { label: 'Juhuslik jaam (maailmast)', value: 'random_world' },
      { label: 'Riik + stiil', value: 'country_style' },
      { label: 'Eesti eelseatud jaamad', value: 'estonian' },
      { label: 'Lemmikud', value: 'favorites' },
    ]);

  return {
    content: 'Vali uus raadiojaam:',
    components: [new ActionRowBuilder().addComponents(modeMenu)],
  };
}

async function showMainModeMenu(channel, interaction = null) {
  pruneMenuMessages();

  if (interaction) {
    try {
      if (interaction.deferred || interaction.replied) {
        return interaction.editReply(buildMainMenu());
      }

      return interaction.update(buildMainMenu());
    } catch (error) {
      console.warn('showMainModeMenu interaction update failed', error);
    }
  }

  // One public menu per channel: a new one replaces the old one.
  const previous = menuMessages.get(channel.id);
  const message = await channel.send(buildMainMenu());
  if (previous) {
    channel.messages.fetch(previous.id).then((old) => old.delete()).catch(() => {});
  }

  menuMessages.set(channel.id, {
    id: message.id,
    expiresAt: Date.now() + MENU_MESSAGE_TTL_MS,
  });
}

async function showCountryMenu(interaction) {
  const options = getFeaturedCountries().map((country) => ({
    label: String(country.name ?? country.label ?? country.code),
    value: String(country.code),
  }));

  const menu = new StringSelectMenuBuilder()
    .setCustomId('radio_country')
    .setPlaceholder('Vali riik')
    .addOptions(options);

  const menuRow = new ActionRowBuilder().addComponents(menu);
  const backBtn = new ButtonBuilder()
    .setCustomId('radio_back_main')
    .setLabel('Tagasi')
    .setStyle(ButtonStyle.Secondary);
  const btnRow = new ActionRowBuilder().addComponents(backBtn);

  await interaction.update({
    content: 'Vali riik:',
    components: [menuRow, btnRow],
  });
}

function buildHelp(prefix) {
  const embed = new EmbedBuilder()
    .setColor('#0066CC')
    .setTitle('Raadioboti abi')
    .setDescription('Liitu häälekanaliga ja vali jaam. Igas häälekanalis mängib korraga üks raadio.')
    .addFields(
      {
        name: 'Raadio',
        value: [
          `\`${prefix}raadio\` – ava jaamade menüü`,
          '`/radio` – ava sama menüü ainult endale või otsi kohe riigi, stiili või nime järgi',
          `\`${prefix}lemmikud\` või \`/lemmikud\` – ava serveri lemmikjaamad`,
          `\`${prefix}stop\` või \`/stop\` – peata raadio oma häälekanalis`,
        ].join('\n'),
      },
      {
        name: 'YouTube ja Spotify',
        value: [
          `\`${prefix}yt <otsing või link>\` – mängi lugu YouTube'ist`,
          `\`${prefix}spotify <otsing või link>\` – mängi Spotify lugu või esitusloendit`,
          `\`${prefix}skip\` – jäta praegune lugu vahele`,
          `\`${prefix}queue\` – näita järjekorda`,
        ].join('\n'),
      },
      {
        name: 'Nupud mängiva jaama all',
        value: '**Vaheta jaama** avab menüü. **Lisa lemmikuks** ja **Eemalda lemmikutest** muudavad selles sõnumis nimetatud jaama. **Peata** lõpetab raadio.',
      }
    );
  return { embeds: [embed] };
}

function buildFavoritesMenu(favorites) {
  const backBtn = new ButtonBuilder()
    .setCustomId('radio_back_main')
    .setLabel('Tagasi')
    .setStyle(ButtonStyle.Secondary);
  const rows = [];

  if (favorites.length > 0) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId('radio_favorite_pick')
      .setPlaceholder('Vali lemmikjaam')
      .addOptions(favorites.slice(0, 25).map((favorite) => ({
        label: String(favorite.name || 'Nimetu jaam').slice(0, 100),
        value: String(favorite.id),
      })));
    rows.push(new ActionRowBuilder().addComponents(menu));
  }

  rows.push(new ActionRowBuilder().addComponents(backBtn));
  return {
    content: favorites.length > 0
      ? `Vali serveri lemmikjaam (${favorites.length}/25):`
      : 'Sellel serveril pole veel lemmikjaamu. Lisa jaam nupuga "Lisa lemmikuks".',
    components: rows,
  };
}

async function showFavoritesMenu(interaction, favorites) {
  const payload = buildFavoritesMenu(favorites);
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.update(payload);
}

async function showStyleMenu(interaction, countryCode) {
  if (!interaction.deferred && !interaction.replied && interaction.deferUpdate) {
    await interaction.deferUpdate();
  }

  let styleOptions;
  try {
    styleOptions = await getAvailableStyleChoices(countryCode, {
      limit: 25,
      includeRandom: true,
      maxProbes: 24,
    });
  } catch (error) {
    console.error(`[FMStream] Could not load styles for ${countryCode}:`, error);
    await interaction.editReply({
      content: 'Raadiojaamade otsing praegu ei vasta. Proovi mõne hetke pärast uuesti.',
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`radio_back_style:${countryCode}`)
          .setLabel('Proovi uuesti')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId('radio_back_country')
          .setLabel('Tagasi')
          .setStyle(ButtonStyle.Secondary)
      )],
    });
    return;
  }

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`radio_style:${countryCode}`)
    .setPlaceholder('Vali stiil/žanr')
    .addOptions(styleOptions);

  const menuRow = new ActionRowBuilder().addComponents(menu);
  const backBtn = new ButtonBuilder()
    .setCustomId('radio_back_country')
    .setLabel('Tagasi')
    .setStyle(ButtonStyle.Secondary);
  const btnRow = new ActionRowBuilder().addComponents(backBtn);

  await interaction.editReply({
    content: `Valitud riik: **${getCountryName(countryCode)}**\nVali nüüd stiil/žanr:`,
    components: [menuRow, btnRow],
  });
}

async function showStationMenu(interaction, countryCode, style) {
  let api;
  try {
    api = await fmstream({ c: countryCode, style, hq: 1 });
  } catch (error) {
    return interaction.update({
      content: 'Tekkis viga jaamade pärimisel. Proovi uuesti.',
      components: [],
    });
  }

  const stations = Array.isArray(api?.data) ? api.data : [];
  if (!stations.length) {
    const backBtn = new ButtonBuilder()
      .setCustomId(`radio_back_style:${countryCode}`)
      .setLabel('Tagasi')
      .setStyle(ButtonStyle.Secondary);
    const btnRow = new ActionRowBuilder().addComponents(backBtn);

    return interaction.update({
      content: `Jaamu ei leitud riigile **${getCountryName(countryCode)}** ja stiiliga **${style}**.\nProovi teist stiili.`,
      components: [btnRow],
    });
  }

  interaction.client.stationCache ??= {};
  interaction.client.stationCache[interaction.guildId] = stations;

  const stationOptions = stations.slice(0, 25).map((station) => ({
    label: (station.program || `Jaam ${station.id}`).slice(0, 100),
    value: String(station.id),
    description: (station.description || '').slice(0, 100) || undefined,
  }));

  const menu = new StringSelectMenuBuilder()
    .setCustomId('radio_station_pick')
    .setPlaceholder('Vali jaam')
    .addOptions(stationOptions);

  const menuRow = new ActionRowBuilder().addComponents(menu);
  const backBtn = new ButtonBuilder()
    .setCustomId(`radio_back_style:${countryCode}`)
    .setLabel('Tagasi')
    .setStyle(ButtonStyle.Secondary);
  const btnRow = new ActionRowBuilder().addComponents(backBtn);

  await interaction.update({
    content: `Vali jaam (**${getCountryName(countryCode)}**, stiil: ${style}):`,
    components: [menuRow, btnRow],
  });
}

module.exports = {
  buildMainMenu,
  showMainModeMenu,
  showCountryMenu,
  showStyleMenu,
  showStationMenu,
  buildFavoritesMenu,
  buildHelp,
  showFavoritesMenu,
};
