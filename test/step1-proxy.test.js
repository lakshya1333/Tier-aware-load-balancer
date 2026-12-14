import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createMockWorker } from '../workers/mockWorker.js';
import { forward } from '../src/core/proxy.js';

const timeouts = { firstByteMs: 500, idleMs: 500, totalMs: 2_000 };

async function setup(t, workerOptions) {
  const worker = createMockWorker({ id: 'w1', chunkDelayMs: 20, ...workerOptions });
  const workerUrl = await worker.listen();
  const results = [];
  const front = http.createServer(async (req, res) => {
    const result = await forward({ url: `${workerUrl}/chat`, body: 'hello', res, timeouts });
    results.push(result);
    if (result.outcome !== 'ok' && !res.headersSent) res.writeHead(502).end();
  });
  await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    front.close();
    front.closeAllConnections();
    await worker.close();
  });
  return { worker, results, url: `http://127.0.0.1:${front.address().port}` };
}

test('streams the whole reply', async (t) => {
  const { url, results } = await setup(t, { chunks: 3 });
  const text = await (await fetch(url, { method: 'POST' })).text();
  assert.equal(text.match(/chunk/g).length, 3);
  assert.match(text, /\[DONE\]/);
  assert.equal(results[0].outcome, 'ok');
});

test('frees the worker when the client disconnects', async (t) => {
  const { url, worker, results } = await setup(t, { chunks: 100 });
  const abort = new AbortController();
  const reply = await fetch(url, { method: 'POST', signal: abort.signal });
  await reply.body.getReader().read();
  abort.abort();
  await sleep(100);
  assert.equal(results[0].outcome, 'client_gone');
  assert.equal(worker.state.inFlight, 0);
});

test('times out a worker that is too slow', async (t) => {
  const { url, results } = await setup(t, { chunkDelayMs: 5_000 });
  await fetch(url, { method: 'POST' }).then((r) => r.text()).catch(() => {});
  assert.equal(results[0].outcome, 'timeout');
});
