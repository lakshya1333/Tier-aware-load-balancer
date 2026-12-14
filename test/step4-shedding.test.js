import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultConfig } from '../src/config.js';
import { Autoscaler } from '../src/core/autoscaler.js';
import { PriorityQueue } from '../src/core/priorityQueue.js';
import { Router } from '../src/core/router.js';
import { Admission } from '../src/middleware/admission.js';
import { RateLimiter } from '../src/middleware/rateLimit.js';
import { startStack } from './stack.js';

test('token bucket refills over time', () => {
  let time = 0;
  const limiter = new RateLimiter(() => time);
  assert.ok(limiter.consume('u', 2).ok);
  assert.ok(limiter.consume('u', 2).ok);
  assert.deepEqual(limiter.consume('u', 2), { ok: false, retryAfter: 30 });
  time += 30_000;
  assert.ok(limiter.consume('u', 2).ok);
});

test('free degrades before premium, and both degrade gradually', () => {
  let time = 0;
  const admission = new Admission(defaultConfig.shedding, () => time);
  const accepted = (tier) => {
    let n = 0;
    for (let i = 0; i < 1_000; i++) n += admission.decide(tier, `user-${i}`).accept;
    return n / 1_000;
  };

  admission.update(0.7);
  assert.equal(accepted('free'), 1);
  admission.update(0.9);
  assert.ok(accepted('free') > 0.45 && accepted('free') < 0.65);
  assert.equal(accepted('premium'), 1);
  admission.update(1);
  assert.ok(accepted('free') > 0.05 && accepted('free') < 0.16);
  assert.ok(accepted('premium') > 0.55 && accepted('premium') < 0.65);
  assert.equal(accepted('enterprise'), 1);

  admission.update(0.2); // a short dip changes nothing
  assert.equal(admission.pressure, 1);
  time += 10_000;
  admission.update(0.2);
  assert.equal(admission.pressure, 0.2);
});

test('enterprise leaves the queue first', async () => {
  let open = false;
  const queue = new PriorityQueue(defaultConfig.queue, () => (open ? {} : null));
  const order = [];
  const premium = queue.wait('premium').then(() => order.push('premium'));
  const enterprise = queue.wait('enterprise').then(() => order.push('enterprise'));
  open = true;
  queue.drain();
  await Promise.all([premium, enterprise]);
  assert.deepEqual(order, ['enterprise', 'premium']);
});

test('overflow grows under pressure, then drains and shrinks', async () => {
  let time = 0;
  let started = 0;
  const stopped = [];
  const router = new Router(defaultConfig, () => time);
  const autoscaler = new Autoscaler(
    router,
    defaultConfig.scaling,
    { start: async () => ({ id: `extra-${++started}`, url: 'http://unused' }), stop: (id) => stopped.push(id) },
    () => time,
  );

  await autoscaler.tick(0.9);
  await autoscaler.tick(0.9); // still cooling down
  assert.equal(router.pools.overflow.workers.length, 3);

  const extra = router.pools.overflow.workers[2];
  extra.inFlight = 1;
  await autoscaler.tick(0.1);
  time += 60_000;
  await autoscaler.tick(0.1);
  await autoscaler.tick(0.1);
  assert.equal(extra.state, 'draining');
  assert.deepEqual(stopped, []); // it still has a request
  extra.inFlight = 0;
  await autoscaler.tick(0.1);
  assert.deepEqual(stopped, ['extra-1']);
  assert.equal(router.pools.overflow.workers.length, 2);
});

test('through the balancer: auth, rate limit and safe retry', async (t) => {
  const stack = await startStack({ sizes: { priority: 2, standard: 1, overflow: 1 }, worker: { chunkDelayMs: 5 } });
  t.after(stack.stop);

  assert.equal((await stack.send('nope')).status, 401);
  const reply = await stack.send('ent-1', { headers: { 'x-tier': 'free', 'x-max-chunks': '1' } });
  assert.equal(reply.headers.get('x-pool'), 'priority');
  assert.equal((await reply.text()).match(/chunk/g).length, 5); // client headers were ignored

  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await stack.send('free-1');
    statuses.push(r.status);
    await r.text();
  }
  assert.deepEqual(statuses.slice(-2), [200, 429]);

  // One priority worker is gone: the message is retried on the other one.
  await stack.mocks['priority-1'].close();
  await sleep(50);
  for (let i = 0; i < 30; i++) {
    const r = await stack.send('ent-2');
    assert.equal(r.status, 200);
    await r.text();
  }
  assert.equal(stack.balancer.router.pools.priority.workers[0].state, 'unhealthy');
});
