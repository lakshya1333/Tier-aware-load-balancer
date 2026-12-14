// The system under test, in its own process so the traffic generator does not slow it down.
import { defaultConfig } from '../src/config.js';
import { startStack } from '../test/stack.js';

// Per-user limits are raised so the test measures shedding, not rate limiting.
const open = { perMinute: 100_000, streams: 1_000, jobs: 10 };
const stack = await startStack({
  config: {
    rateLimits: { ...defaultConfig.rateLimits, free: open, premium: open, enterprise: open, orgPerMinute: 1e7, ipPerMinute: 1e7 },
    scaling: { ...defaultConfig.scaling, upCooldownMs: 1_000 },
  },
});

let peakOverflow = 0;
const watch = setInterval(() => {
  peakOverflow = Math.max(peakOverflow, stack.balancer.router.pools.overflow.workers.length);
}, 100);

process.on('message', async () => {
  clearInterval(watch);
  process.send({ peakOverflow, metrics: stack.balancer.metrics });
  await stack.stop();
  process.disconnect();
});
process.send({ url: stack.url });
