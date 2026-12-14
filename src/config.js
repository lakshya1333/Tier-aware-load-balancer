// Every number the balancer uses. Starting values: tune them with load tests.
const workers = (prefix, firstPort, count) =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i + 1}`, url: `http://127.0.0.1:${firstPort + i}` }));

// Demo API keys, for local learning only: free-1..free-300, premium-1..premium-200, ent-1..ent-100.
function demoApiKeys() {
  const keys = new Map();
  for (const [prefix, tier, count] of [['free', 'free', 300], ['premium', 'premium', 200], ['ent', 'enterprise', 100]]) {
    for (let i = 1; i <= count; i++) {
      const org = tier === 'free' ? null : `${prefix}-org-${(i % 5) + 1}`;
      keys.set(`${prefix}-${i}`, { userId: `${prefix}-${i}`, tier, org });
    }
  }
  return keys;
}

export const defaultConfig = {
  port: Number(process.env.PORT) || 8080,
  host: '127.0.0.1',
  maxBodyBytes: '64kb',
  shutdownGraceMs: 30_000, // how long active replies may take to finish on shutdown
  backlog: 8_192, // connections that may wait to be accepted during a spike
  apiKeys: demoApiKeys(),

  slotsPerWorker: 20,
  pools: {
    priority: workers('priority', 4001, 3),
    standard: workers('standard', 4004, 4),
    overflow: workers('overflow', 4008, 2),
  },
  jobWorkers: workers('job', 4101, 2),

  timeouts: { firstByteMs: 10_000, idleMs: 15_000, totalMs: 120_000 },

  routing: {
    freeMaxShareOfStandard: 0.6,
    overflowHeldForEnterprise: 0.25,
    borrowPriorityBelow: 0.5,
    freeOverflowBelow: 0.85,
  },

  health: { intervalMs: 5_000, timeoutMs: 1_000, failuresToEject: 3, successesToRecover: 2, cooldownMs: 10_000 },

  rateLimits: {
    free: { perMinute: 10, streams: 1, jobs: 1 },
    premium: { perMinute: 60, streams: 3, jobs: 5 },
    enterprise: { perMinute: 600, streams: 20, jobs: 50 },
    orgPerMinute: 3_000,
    ipPerMinute: 6_000,
    blockedIps: [],
  },

  queue: {
    waitMs: { enterprise: 2_000, premium: 1_000, free: 0 },
    maxLength: { enterprise: 500, premium: 300, free: 0 },
  },

  shedding: {
    free: { startsAt: 0.8, minShare: 0.1, maxChunks: 3 },
    premium: { startsAt: 0.92, minShare: 0.6, maxChunks: 4 },
    fallBelowBy: 0.1,
    fallAfterMs: 10_000,
    latencyTargetMs: 2_000,
    stickyWindowMs: 30_000,
  },

  scaling: {
    enabled: true,
    minWorkers: 2,
    maxWorkers: 6,
    upAt: 0.7,
    downAt: 0.5,
    upCooldownMs: 10_000,
    downAfterMs: 60_000,
    checkEveryMs: 1_000,
  },

  jobs: { maxQueued: 1_000, lowerTierEvery: 5, keepResultMs: 10 * 60_000, timeoutMs: 5 * 60_000 },
};
