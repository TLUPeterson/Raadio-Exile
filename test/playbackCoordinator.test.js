const test = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackCoordinator, LEASE_TTL_MS } = require('../playbackCoordinator');

const guildId = 'guild';

// sessions maps a bot number to the voice channel it plays in (null = idle).
function createPool(sessions, options = {}) {
  const commands = [];
  const coordinator = new PlaybackCoordinator({
    now: options.now,
    collectStatuses: async () => Object.entries(sessions).map(([number, channel]) => ({
      instanceNumber: Number(number),
      online: true,
      bot: { name: `Bot${number}` },
      guilds: [{ id: guildId, session: channel ? { voiceChannelId: channel } : null }],
    })),
    sendCommand: async (instanceNumber, command) => {
      commands.push([instanceNumber, command.operation]);
      if (options.failOn === instanceNumber) throw new Error('offline');
      sessions[instanceNumber] = command.operation === 'play' ? command.voiceChannelId : null;
      return { ok: true };
    },
  });
  return { coordinator, commands, sessions };
}

test('a second bot forwards to the bot already playing in the channel', async () => {
  const { coordinator, commands, sessions } = createPool({ 1: 'voice', 2: null, 3: null });
  const result = await coordinator.play({ guildId, voiceChannelId: 'voice' }, 3);
  assert.equal(result.forwarded, true);
  assert.equal(result.instanceNumber, 1);
  assert.deepEqual(commands, [[1, 'play']]);
  assert.equal(sessions[3], null);
});

test('an idle bot plays its own request when the channel is empty', async () => {
  const { coordinator, commands } = createPool({ 1: null, 2: null, 3: null });
  const result = await coordinator.play({ guildId, voiceChannelId: 'voice' }, 2);
  assert.equal(result.instanceNumber, 2);
  assert.equal(result.forwarded, undefined);
  assert.deepEqual(commands, []);
});

test('two bots starting at the same moment settle on one bot', async () => {
  const { coordinator, commands } = createPool({ 1: null, 2: null, 3: null });
  const [first, second] = await Promise.all([
    coordinator.play({ guildId, voiceChannelId: 'voice' }, 1),
    coordinator.play({ guildId, voiceChannelId: 'voice' }, 3),
  ]);
  assert.equal(first.instanceNumber, 1);
  assert.equal(second.instanceNumber, 1);
  assert.deepEqual(commands, [[1, 'play']]);
});

test('different voice channels still get different bots', async () => {
  const { coordinator } = createPool({ 1: null, 2: null, 3: null });
  const [first, second] = await Promise.all([
    coordinator.reserve({ guildId, voiceChannelId: 'a', preferredInstance: 1 }),
    coordinator.reserve({ guildId, voiceChannelId: 'b', preferredInstance: 1 }),
  ]);
  assert.notEqual(first.instanceNumber, second.instanceNumber);
});

test('reports when every bot is busy in other channels', async () => {
  const { coordinator } = createPool({ 1: 'a', 2: 'b', 3: 'c' });
  assert.deepEqual(await coordinator.play({ guildId, voiceChannelId: 'd' }, 1), { noFreeBot: true });
});

test('released, expired and crashed leases free the bot again', async () => {
  let time = 0;
  const { coordinator } = createPool({ 1: null }, { now: () => time });
  const take = (voiceChannelId) => coordinator.reserve({ guildId, voiceChannelId });

  const first = await take('a');
  assert.equal(await take('b'), null);
  coordinator.release(first.leaseId);
  assert.ok(await take('b'));
  time += LEASE_TTL_MS + 1;
  assert.ok(await take('c'));
  coordinator.releaseInstance(1);
  assert.ok(await take('d'));
});

test('stop ends every bot in the caller\'s channel and no others', async () => {
  const { coordinator, sessions } = createPool({ 1: 'voice', 2: 'voice', 3: 'other' });
  assert.deepEqual(await coordinator.stop({ guildId, voiceChannelId: 'voice' }), { stopped: 2, failed: 0 });
  assert.deepEqual(sessions, { 1: null, 2: null, 3: 'other' });
});

test('stop without a voice channel only acts when it is unambiguous', async () => {
  const single = createPool({ 1: null, 2: 'voice', 3: null });
  assert.equal((await single.coordinator.stop({ guildId })).stopped, 1);

  const several = createPool({ 1: 'a', 2: 'b', 3: null });
  assert.equal((await several.coordinator.stop({ guildId })).reason, 'multiple-channels');
  assert.deepEqual(several.commands, []);
});

test('stop reports idle, other channels and failures', async () => {
  assert.equal((await createPool({ 1: null }).coordinator.stop({ guildId })).reason, 'idle');
  assert.equal((await createPool({ 1: 'a' }).coordinator.stop({ guildId, voiceChannelId: 'b' })).reason, 'other-channel');
  const failing = createPool({ 1: 'a', 2: 'a' }, { failOn: 1 });
  assert.deepEqual(await failing.coordinator.stop({ guildId, voiceChannelId: 'a' }), { stopped: 1, failed: 1 });
});
