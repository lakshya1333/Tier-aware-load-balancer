// Decides which pool and worker a request goes to, and holds the slot until release().
import { Pool } from './workerPool.js';

const ORDER = {
  enterprise: ['priority', 'overflow', 'standard'],
  premium: ['standard', 'overflow', 'priority'],
  free: ['standard', 'overflow'],
};

export class Router {
  constructor(config, now = Date.now) {
    this.rules = config.routing;
    this.pools = Object.fromEntries(
      Object.entries(config.pools).map(([name, specs]) => [name, new Pool(name, specs, config.slotsPerWorker, config.health, now)]),
    );
  }

  // Share of standard + overflow slots in use. Priority is left out on purpose.
  get pressure() {
    const { standard, overflow } = this.pools;
    const slots = standard.slots + overflow.slots;
    return slots === 0 ? 1 : Math.min(1, (standard.inFlight + overflow.inFlight) / slots);
  }

  allows(tier, pool, { pressure, isJob }) {
    const rules = this.rules;
    if (tier === 'enterprise') return true;
    if (pool.name === 'standard') {
      return tier !== 'free' || pool.freeInFlight < Math.floor(pool.slots * rules.freeMaxShareOfStandard);
    }
    if (pool.name === 'overflow') {
      if (tier === 'free' && pressure >= rules.freeOverflowBelow) return false;
      return pool.inFlight < Math.floor(pool.slots * (1 - rules.overflowHeldForEnterprise));
    }
    // Priority pool: only premium may borrow, and only while it is quiet and healthy.
    return tier === 'premium' && !isJob && pool.status === 'healthy' && pool.inFlight < Math.floor(pool.slots * rules.borrowPriorityBelow);
  }

  // Returns { worker, pool, release() } or null when nothing this tier may use is free.
  acquire(tier, { exclude, pressure = this.pressure, isJob = false } = {}) {
    for (const name of ORDER[tier]) {
      const pool = this.pools[name];
      if (!this.allows(tier, pool, { pressure, isJob })) continue;
      const worker = pool.pick(exclude);
      if (!worker) continue;

      worker.inFlight++;
      if (tier === 'free') pool.freeInFlight++;
      let released = false;
      return {
        worker,
        pool: name,
        release: () => {
          if (released) return;
          released = true;
          worker.inFlight--;
          if (tier === 'free') pool.freeInFlight--;
        },
      };
    }
    return null;
  }

  get workers() {
    return Object.values(this.pools).flatMap((pool) => pool.workers);
  }
}
