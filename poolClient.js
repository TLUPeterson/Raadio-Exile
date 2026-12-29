// Runs in each bot process and talks to the pool launcher.
const PLAY_TIMEOUT_MS = 70_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const pendingRequests = new Map();
let nextRequestId = 0;

function isPooled() {
  return Number(process.env.BOT_INSTANCE_COUNT || 1) > 1 && typeof process.send === 'function';
}

if (typeof process.send === 'function') {
  process.on('message', (message) => {
    if (message?.type !== 'pool-result') return;
    const pending = pendingRequests.get(message.requestId);
    if (!pending) return;
    pendingRequests.delete(message.requestId);
    clearTimeout(pending.timeoutId);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  });
}

function request(operation, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const requestId = `${process.pid}-${nextRequestId += 1}`;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`Pool request timed out: ${operation}`));
    }, timeoutMs);
    pendingRequests.set(requestId, { resolve, reject, timeoutId });
    process.send({ type: 'pool-request', requestId, operation, payload });
  });
}

module.exports = {
  isPooled,
  play: (command) => request('play', command, PLAY_TIMEOUT_MS),
  reserve: (guildId, voiceChannelId) => request('reserve', { guildId, voiceChannelId }),
  release: (leaseId) => process.send({ type: 'pool-release', leaseId }),
  stop: (guildId, voiceChannelId, userId) => request('stop', { guildId, voiceChannelId, userId }),
  findStation: (guildId, query) => request('find-station', { guildId, ...query }),
};
