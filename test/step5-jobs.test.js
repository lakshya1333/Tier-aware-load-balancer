import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startStack } from './stack.js';

test('a job is accepted at once, run later, and only its owner can read it', async (t) => {
  const stack = await startStack({ worker: { chunkDelayMs: 40 } });
  t.after(stack.stop);
  const submit = () => stack.send('free-1', { path: '/v1/jobs', headers: { 'idempotency-key': 'abc' } });
  const read = (key, id) => stack.send(key, { method: 'GET', body: undefined, path: `/v1/jobs/${id}` });

  const accepted = await submit();
  assert.equal(accepted.status, 202);
  const { jobId } = await accepted.json();
  assert.equal((await (await submit()).json()).jobId, jobId); // resent, not run twice
  assert.equal((await stack.send('free-1', { path: '/v1/jobs' })).status, 429); // free: one at a time

  // Chat still works while the job runs.
  assert.equal((await stack.send('free-2')).status, 200);

  await sleep(400);
  assert.equal((await (await read('free-1', jobId)).json()).state, 'done');
  assert.equal((await read('free-2', jobId)).status, 404);
});
