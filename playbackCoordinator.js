// Runs in the pool launcher. Decides which bot plays in which voice channel so
// that a voice channel never ends up with more than one radio bot.
const LEASE_TTL_MS = 80_000;

class PlaybackCoordinator {
  constructor({ collectStatuses, sendCommand, now = Date.now }) {
    this.collectStatuses = collectStatuses;
    this.sendCommand = sendCommand;
    this.now = now;
    this.leases = new Map();
    this.nextLeaseId = 0;
    this.queue = Promise.resolve();
  }

  enqueue(operation) {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => {});
    return result;
  }

  getLeases(guildId) {
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= this.now()) this.leases.delete(id);
    }
    return [...this.leases.values()].filter((lease) => lease.guildId === guildId);
  }

  // Picks the bot for a voice channel and holds it until release() is called.
  // The lease covers the gap before the bot's voice connection is visible.
  reserve({ guildId, voiceChannelId, preferredInstance = null }) {
    return this.enqueue(async () => {
      const statuses = await this.collectStatuses();
      const candidates = statuses
        .filter((status) => status.online !== false)
        .map((status) => {
          const guild = status.guilds?.find((item) => item.id === guildId);
          return guild && {
            instanceNumber: status.instanceNumber,
            botName: status.bot?.name || `Bot ${status.instanceNumber}`,
            channelId: guild.session?.voiceChannelId || null,
          };
        })
        .filter(Boolean)
        .sort((a, b) => (b.instanceNumber === preferredInstance) - (a.instanceNumber === preferredInstance));

      const leases = this.getLeases(guildId);
      const leasedHere = leases.find((lease) => lease.voiceChannelId === voiceChannelId);
      const isLeased = (candidate) => leases.some((lease) => lease.instanceNumber === candidate.instanceNumber);

      const winner =
        candidates.find((candidate) => candidate.channelId === voiceChannelId) ||
        candidates.find((candidate) => !candidate.channelId && candidate.instanceNumber === leasedHere?.instanceNumber) ||
        candidates.find((candidate) => !candidate.channelId && !isLeased(candidate));
      if (!winner) return null;

      const leaseId = this.nextLeaseId += 1;
      this.leases.set(leaseId, {
        guildId,
        voiceChannelId,
        instanceNumber: winner.instanceNumber,
        expiresAt: this.now() + LEASE_TTL_MS,
      });
      return { leaseId, instanceNumber: winner.instanceNumber, botName: winner.botName };
    });
  }

  release(leaseId) {
    this.leases.delete(leaseId);
  }

  releaseInstance(instanceNumber) {
    for (const [id, lease] of this.leases) {
      if (lease.instanceNumber === instanceNumber) this.leases.delete(id);
    }
  }

  // When the requesting bot wins it plays locally and releases the lease itself.
  // Otherwise the command is forwarded to the bot that owns the channel.
  async play(command, requestingInstance = null) {
    const reservation = await this.reserve({
      guildId: command.guildId,
      voiceChannelId: command.voiceChannelId,
      preferredInstance: requestingInstance,
    });
    if (!reservation) return { noFreeBot: true };
    if (reservation.instanceNumber === requestingInstance) return reservation;

    try {
      const result = await this.sendCommand(reservation.instanceNumber, { ...command, operation: 'play' });
      return {
        ...result,
        instanceNumber: reservation.instanceNumber,
        botName: reservation.botName,
        forwarded: true,
      };
    } finally {
      this.release(reservation.leaseId);
    }
  }

  // Stops every bot in the given voice channel. Without a channel it only acts
  // when a single voice channel is active, so it never guesses between radios.
  async stop({ guildId, voiceChannelId = null, userId = null }) {
    const statuses = await this.collectStatuses();
    const active = statuses
      .map((status) => ({
        instanceNumber: status.instanceNumber,
        channelId: status.guilds?.find((guild) => guild.id === guildId)?.session?.voiceChannelId || null,
      }))
      .filter((bot) => bot.channelId);

    if (active.length === 0) return { stopped: 0, reason: 'idle' };
    if (!voiceChannelId && new Set(active.map((bot) => bot.channelId)).size > 1) {
      return { stopped: 0, reason: 'multiple-channels' };
    }

    const targets = voiceChannelId ? active.filter((bot) => bot.channelId === voiceChannelId) : active;
    if (targets.length === 0) return { stopped: 0, reason: 'other-channel' };

    const results = await Promise.allSettled(targets.map((bot) =>
      this.sendCommand(bot.instanceNumber, { operation: 'stop', guildId, userId })
    ));
    const failed = results.filter((result) => result.status === 'rejected');
    failed.forEach((result) => console.error('[Bot Pool] Stop failed:', result.reason));
    return { stopped: results.length - failed.length, failed: failed.length };
  }
}

module.exports = { PlaybackCoordinator, LEASE_TTL_MS };
