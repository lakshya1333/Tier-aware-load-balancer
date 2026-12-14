// Short waiting line for requests when every allowed slot is busy.
const TIERS = ['enterprise', 'premium', 'free']; // highest first

export class PriorityQueue {
  constructor(limits, acquire) {
    this.limits = limits;
    this.acquire = acquire; // (tier) => lease or null
    this.waiting = { enterprise: [], premium: [], free: [] };
  }

  // Used so a new request cannot jump ahead of someone already waiting.
  hasWaitingAtOrAbove(tier) {
    return TIERS.slice(0, TIERS.indexOf(tier) + 1).some((t) => this.waiting[t].length > 0);
  }

  // Resolves with a lease, or null if the line is full, the wait is too long, or the client left.
  wait(tier, signal) {
    const line = this.waiting[tier];
    if (signal?.aborted || line.length >= this.limits.maxLength[tier]) return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry = {
        done: (lease) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', leave);
          resolve(lease);
        },
      };
      const leave = () => {
        const index = line.indexOf(entry);
        if (index !== -1) line.splice(index, 1);
        entry.done(null);
      };
      const timer = setTimeout(leave, this.limits.waitMs[tier]);
      signal?.addEventListener('abort', leave, { once: true });
      line.push(entry);
    });
  }

  // Hands free slots to waiters, highest tier first. Call whenever a slot may have opened.
  drain() {
    for (const tier of TIERS) {
      const line = this.waiting[tier];
      while (line.length > 0) {
        const lease = this.acquire(tier);
        if (!lease) break;
        line.shift().done(lease);
      }
    }
  }

  get lengths() {
    return Object.fromEntries(TIERS.map((t) => [t, this.waiting[t].length]));
  }
}
