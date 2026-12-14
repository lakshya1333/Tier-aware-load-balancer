// Load shedding: as pressure rises, free degrades first, then premium. Enterprise never.
import { createHash } from 'node:crypto';

export class Admission {
  constructor(rules, now = Date.now) {
    this.rules = rules;
    this.now = now;
    this.pressure = 0;
    this.calmSince = null;
  }

  // Pressure rises immediately but falls only after staying low, to avoid flapping.
  update(current, latencyMs = 0) {
    const level = latencyMs > this.rules.latencyTargetMs ? Math.max(current, 0.85) : current;
    if (level >= this.pressure) {
      this.pressure = level;
      this.calmSince = null;
    } else if (level > this.pressure - this.rules.fallBelowBy) {
      this.calmSince = null;
    } else {
      this.calmSince ??= this.now();
      if (this.now() - this.calmSince >= this.rules.fallAfterMs) {
        this.pressure = level;
        this.calmSince = null;
      }
    }
    return this.pressure;
  }

  // Share of a tier's users accepted: 100% at startsAt, sliding down to minShare when full.
  acceptedShare(tier) {
    const rule = this.rules[tier];
    if (!rule || this.pressure <= rule.startsAt) return 1;
    const over = Math.min(1, (this.pressure - rule.startsAt) / (1 - rule.startsAt));
    return 1 - over * (1 - rule.minShare);
  }

  // Returns { accept, maxChunks }. maxChunks asks the worker for a shorter reply.
  decide(tier, userId, { canBorrow = false } = {}) {
    const rule = this.rules[tier];
    if (!rule || this.pressure < rule.startsAt || (tier === 'premium' && canBorrow)) return { accept: true };
    // Hashing the user (not rolling a dice) keeps one user's result stable for a while.
    const window = Math.floor(this.now() / this.rules.stickyWindowMs);
    const roll = createHash('sha256').update(`${userId}:${window}`).digest().readUInt32BE(0) / 2 ** 32;
    return { accept: roll < this.acceptedShare(tier), maxChunks: rule.maxChunks };
  }
}
