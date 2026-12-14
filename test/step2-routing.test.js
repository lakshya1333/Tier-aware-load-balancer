import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig } from '../src/config.js';
import { Router } from '../src/core/router.js';

const specs = (name, n) => Array.from({ length: n }, (_, i) => ({ id: `${name}-${i}`, url: 'http://unused' }));

// Small cluster: 10 priority slots, 10 standard, 8 overflow.
const config = {
  ...defaultConfig,
  slotsPerWorker: 2,
  pools: { priority: specs('p', 5), standard: specs('s', 5), overflow: specs('o', 4) },
};

// Takes slots until the tier is refused, and returns how many it got from each pool.
function fill(router, tier, options) {
  const got = { priority: 0, standard: 0, overflow: 0 };
  let lease;
  while ((lease = router.acquire(tier, options))) got[lease.pool]++;
  return got;
}

test('enterprise can use everything, priority first', () => {
  const router = new Router(config);
  assert.equal(router.acquire('enterprise').pool, 'priority');
  assert.deepEqual(fill(router, 'enterprise'), { priority: 9, standard: 10, overflow: 8 });
});

test('free is capped and never touches priority', () => {
  const got = fill(new Router(config), 'free');
  assert.equal(got.priority, 0);
  assert.equal(got.standard, 6); // 60% of 10
  assert.equal(got.overflow, 6); // the rest of overflow is held for enterprise
});

test('premium borrows priority only after the others are full, and only up to half', () => {
  const router = new Router(config);
  assert.equal(router.acquire('premium').pool, 'standard');
  assert.deepEqual(fill(router, 'premium'), { priority: 5, standard: 9, overflow: 6 });
  assert.equal(router.acquire('enterprise').pool, 'priority'); // room is still there
});

test('jobs do not borrow priority', () => {
  assert.equal(fill(new Router(config), 'premium', { isJob: true }).priority, 0);
});

test('releasing twice frees one slot only', () => {
  const router = new Router(config);
  const a = router.acquire('free');
  router.acquire('free');
  a.release();
  a.release();
  assert.equal(router.pools.standard.inFlight, 1);
  assert.equal(router.pools.standard.freeInFlight, 1);
});
