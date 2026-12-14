import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { forward } from '../src/core/proxy.js';
import { startStack } from './stack.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

test('a reply longer than the total limit does not count against the worker', async (t) => {
  const stack = await startStack({
    sizes: { priority: 1, standard: 0, overflow: 0 },
    worker: { chunks: 100, chunkDelayMs: 20 },
    config: { timeouts: { firstByteMs: 500, idleMs: 500, totalMs: 150 } },
  });
  t.after(stack.stop);
  for (let i = 1; i <= 4; i++) {
    const reply = await stack.send(`ent-${i}`);
    await assert.rejects(reply.text()); // still cut off at the limit
  }
  assert.equal(stack.balancer.router.pools.priority.workers[0].state, 'healthy');
});

test('a client that stops reading is not blamed on the worker', async (t) => {
  // A worker with far more to send than the network buffers can hold.
  const worker = http.createServer((req, res) => {
    res.writeHead(200);
    const block = Buffer.alloc(1 << 20);
    const pump = () => {
      while (!res.destroyed && res.write(block));
    };
    res.on('drain', pump);
    pump();
  });
  const workerUrl = await listen(worker);
  let done;
  const result = new Promise((resolve) => (done = resolve));
  const front = http.createServer(async (req, res) => {
    done(await forward({ url: workerUrl, res, timeouts: { firstByteMs: 500, idleMs: 300, totalMs: 5_000 } }));
  });
  const frontUrl = await listen(front);
  const client = http.request(frontUrl, { method: 'POST' });
  client.on('response', (reply) => reply.pause());
  client.on('error', () => {});
  client.end();
  t.after(() => {
    client.destroy();
    for (const server of [front, worker]) {
      server.close();
      server.closeAllConnections();
    }
  });
  assert.equal((await result).outcome, 'client_gone');
});

test('shutdown lets an active reply finish and takes no new requests', async (t) => {
  const stack = await startStack({ worker: { chunkDelayMs: 60 }, config: { shutdownGraceMs: 3_000 } });
  t.after(stack.stop);
  const reply = await stack.send('ent-1');
  const started = Date.now();
  const stopped = stack.balancer.stop();
  await assert.rejects(stack.send('ent-2').then((r) => (r.ok ? r : Promise.reject(new Error(`status ${r.status}`)))));
  assert.match(await reply.text(), /\[DONE\]/);
  await stopped;
  assert.ok(Date.now() - started < 1_500, 'should not wait for the whole grace period');
});

test('shutdown cuts replies that outlast the grace period', async (t) => {
  const stack = await startStack({ worker: { chunks: 100, chunkDelayMs: 50 }, config: { shutdownGraceMs: 200 } });
  t.after(stack.stop);
  const reply = await stack.send('ent-1');
  const cut = assert.rejects(reply.text());
  await stack.balancer.stop();
  await cut;
});
