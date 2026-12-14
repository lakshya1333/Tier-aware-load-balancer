import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockWorker } from '../workers/mockWorker.js';

test('worker streams a reply, and fails or reports busy on demand', async (t) => {
  const worker = createMockWorker({ id: 'w1', capacity: 1, chunkDelayMs: 20 });
  const url = await worker.listen();
  t.after(() => worker.close());

  const first = await fetch(`${url}/chat`, { method: 'POST' });
  const busy = await fetch(`${url}/chat`, { method: 'POST' });
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('x-worker-busy'), '1');
  assert.match(await first.text(), /\[DONE\]/);

  worker.state.fail = true;
  assert.equal((await fetch(`${url}/health`)).status, 500);
  worker.state.down = true;
  await assert.rejects(fetch(`${url}/health`));
});
