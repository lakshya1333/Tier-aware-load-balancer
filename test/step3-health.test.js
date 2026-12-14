import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig } from '../src/config.js';
import { Router } from '../src/core/router.js';
import { startHealthChecker } from '../src/core/healthChecker.js';
import { createMockWorker } from '../workers/mockWorker.js';

test('a dead worker is removed, then comes back after recovering', async (t) => {
  const mock = createMockWorker({ id: 'p1' });
  const url = await mock.listen();
  let time = 0;
  const config = { ...defaultConfig, pools: { priority: [{ id: 'p1', url }], standard: [], overflow: [] } };
  const router = new Router(config, () => time);
  const checker = startHealthChecker(router, config);
  t.after(async () => {
    checker.stop();
    await mock.close();
  });
  const [worker] = router.workers;

  mock.state.down = true;
  for (let i = 0; i < 3; i++) await checker.checkAll();
  assert.equal(worker.state, 'unhealthy');
  assert.equal(router.pools.priority.status, 'down');
  assert.equal(router.acquire('enterprise'), null);

  mock.state.down = false;
  time += config.health.cooldownMs;
  await checker.checkAll();
  assert.equal(worker.state, 'recovering');
  await checker.checkAll();
  assert.equal(worker.state, 'healthy');
});
