// Failure cases: what happens when things go wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultConfig } from '../src/config.js';
import { processProvisioner } from '../src/core/autoscaler.js';
import { JobService } from '../src/core/jobs.js';
import { Router } from '../src/core/router.js';
import { startStack } from './stack.js';

const one = { priority: 1, standard: 1, overflow: 0 };

async function start(t, options) {
  const stack = await startStack(options);
  t.after(stack.stop);
  return stack;
}

const status = async (promise) => {
  const reply = await promise;
  await reply.text().catch(() => {});
  return reply.status;
};

test('a worker that fails real requests is removed even if its health check passes', () => {
  const router = new Router({ ...defaultConfig, pools: { priority: [{ id: 'p', url: 'x' }], standard: [], overflow: [] } });
  const [worker] = router.workers;
  for (let i = 0; i < 3; i++) {
    worker.recordFailure('traffic');
    worker.recordSuccess(undefined, 'check'); // the /health call succeeds in between
  }
  assert.equal(worker.state, 'unhealthy');
});

test('a failure while recovering removes the worker again', () => {
  let time = 0;
  const router = new Router({ ...defaultConfig, pools: { priority: [{ id: 'p', url: 'x' }], standard: [], overflow: [] } }, () => time);
  const [worker] = router.workers;
  for (let i = 0; i < 3; i++) worker.recordFailure();
  time += 10_000;
  assert.ok(worker.canTake());
  worker.recordFailure();
  assert.equal(worker.state, 'unhealthy');
});

test('premium stops borrowing when the priority pool is degraded', () => {
  const specs = (n) => Array.from({ length: n }, (_, i) => ({ id: `${n}-${i}`, url: 'x' }));
  const router = new Router({ ...defaultConfig, pools: { priority: specs(3), standard: [], overflow: [] } });
  assert.equal(router.acquire('premium').pool, 'priority');
  for (let i = 0; i < 3; i++) router.pools.priority.workers[0].recordFailure();
  assert.equal(router.acquire('premium'), null);
  assert.equal(router.acquire('enterprise').pool, 'priority');
});

test('slow worker gives 504, broken worker gives 502', async (t) => {
  const stack = await start(t, {
    sizes: one,
    worker: { chunkDelayMs: 300 },
    config: { timeouts: { firstByteMs: 100, idleMs: 1_000, totalMs: 2_000 } },
  });
  assert.equal(await status(stack.send('ent-1')), 504);
  stack.mocks['priority-1'].state.fail = true;
  assert.equal(await status(stack.send('ent-2')), 502);
});

test('a worker crashing mid-reply cuts the stream and frees the slot', async (t) => {
  const stack = await start(t, { sizes: one, worker: { chunkDelayMs: 50 } });
  const reply = await stack.send('ent-1');
  await stack.mocks['priority-1'].close();
  await assert.rejects(reply.text());
  await sleep(50);
  assert.equal(stack.balancer.router.pools.priority.inFlight, 0);
  assert.equal(stack.balancer.metrics.enterprise.failed, 1);
});

test('queue: waits for a slot, gives up after the limit, rejects when full', async (t) => {
  const stack = await start(t, {
    sizes: { priority: 1, standard: 0, overflow: 0 },
    worker: { chunkDelayMs: 40 },
    config: { slotsPerWorker: 1, queue: { waitMs: { enterprise: 600, premium: 0, free: 0 }, maxLength: { enterprise: 1, premium: 0, free: 0 } } },
  });
  const first = stack.send('ent-1');
  await sleep(40);
  const waiting = stack.send('ent-2');
  await sleep(40);
  assert.equal(await status(stack.send('ent-3')), 503); // line is full
  assert.equal(await status(first), 200);
  assert.equal(await status(waiting), 200); // got the slot when it opened

  stack.mocks['priority-1'].state.chunkDelayMs = 300;
  const long = stack.send('ent-4');
  await sleep(40);
  assert.equal(await status(stack.send('ent-5')), 503); // waited 600 ms, reply takes 1500 ms
  assert.equal(await status(long), 200);
});

test('a client that leaves the queue does not take a slot later', async (t) => {
  const stack = await start(t, { sizes: { priority: 1, standard: 0, overflow: 0 }, worker: { chunkDelayMs: 40 }, config: { slotsPerWorker: 1 } });
  const first = stack.send('ent-1');
  await sleep(40);
  const abort = new AbortController();
  const gone = assert.rejects(stack.send('ent-2', { signal: abort.signal }));
  await sleep(40);
  abort.abort();
  await gone;
  assert.equal(await status(first), 200);
  await sleep(50);
  assert.equal(stack.mocks['priority-1'].state.served, 1);
  assert.equal(stack.balancer.router.pools.priority.inFlight, 0);
});

test('limits: streams at once, organisation, body size, blocked address', async (t) => {
  const stack = await start(t, { sizes: one, worker: { chunkDelayMs: 30 } });
  const open = stack.send('free-1');
  await sleep(30);
  assert.equal(await status(stack.send('free-1')), 429); // free: one stream at a time
  assert.equal(await status(open), 200);
  assert.equal(await status(stack.send('free-1')), 200); // the stream count was released
  assert.equal(await status(stack.send('ent-1', { body: 'x'.repeat(70_000) })), 413);

  const limited = await start(t, { sizes: one, worker: { chunkDelayMs: 5 }, config: { rateLimits: { ...defaultConfig.rateLimits, orgPerMinute: 1 } } });
  assert.equal(await status(limited.send('ent-1')), 200);
  assert.equal(await status(limited.send('ent-6')), 429); // same organisation

  const blocked = await start(t, { sizes: one, config: { rateLimits: { ...defaultConfig.rateLimits, blockedIps: ['127.0.0.1'] } } });
  assert.equal(await status(blocked.send('ent-1')), 403);
});

test('a flood of free traffic does not hurt enterprise', async (t) => {
  const stack = await start(t, { worker: { chunkDelayMs: 40 } });
  const free = Array.from({ length: 150 }, (_, i) => status(stack.send(`free-${i + 1}`)));
  await sleep(50);
  const enterprise = await Promise.all(Array.from({ length: 40 }, (_, i) => status(stack.send(`ent-${i + 1}`))));
  assert.ok(enterprise.every((s) => s === 200));
  const results = await Promise.all(free);
  assert.ok(results.includes(503) && results.includes(200));
  assert.ok(results.every((s) => s === 200 || s === 503));
});

test('jobs: a failing job is tried twice, then marked failed', async (t) => {
  const stack = await start(t, { jobWorkers: 1, worker: { chunkDelayMs: 5 } });
  stack.mocks['job-1'].state.fail = true;
  const { jobId } = await (await stack.send('premium-1', { path: '/v1/jobs' })).json();
  await sleep(150);
  const job = stack.balancer.jobs.get(jobId, 'premium-1');
  assert.equal(job.state, 'failed');
  assert.equal(job.attempts, 2);
  assert.equal(stack.balancer.jobs.active.size, 0); // the user can submit again
});

test('jobs: enterprise goes first, but free is not starved', () => {
  const jobs = new JobService({ ...defaultConfig, jobWorkers: [] });
  const submit = (tier, i) => jobs.submit({ userId: `${tier}-${i}`, tier, body: '', maxActive: 1 });
  submit('free', 0);
  for (let i = 0; i < 6; i++) submit('enterprise', i);
  const order = Array.from({ length: 6 }, () => jobs.next().tier);
  assert.deepEqual(order, ['enterprise', 'enterprise', 'enterprise', 'enterprise', 'free', 'enterprise']);
});

test('the real provisioner starts and stops a worker process', async (t) => {
  const provisioner = processProvisioner(2);
  t.after(provisioner.stopAll);
  const { id, url } = await provisioner.start();
  assert.equal((await fetch(`${url}/health`)).status, 200);
  provisioner.stop(id);
  await sleep(300);
  await assert.rejects(fetch(`${url}/health`, { signal: AbortSignal.timeout(500) }));
});
