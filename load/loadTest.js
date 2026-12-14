// Sends a traffic spike through the balancer and reports what each tier experienced.
// Everything still runs on one machine, so treat the delays as rough.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const seconds = Number(process.argv[2]) || 20;
const scale = Number(process.argv[3]) || 1; // 0.33 is about normal load
const rampSeconds = 5;
// Requests per second per tier. Each reply takes about 0.5 s, so this is roughly 3x the base slots.
const traffic = [
  { tier: 'enterprise', key: 'ent', users: 100, perSecond: 80, connections: 100 },
  { tier: 'premium', key: 'premium', users: 200, perSecond: 150, connections: 200 },
  { tier: 'free', key: 'free', users: 300, perSecond: 850, connections: 600 },
];

const system = fork(fileURLToPath(new URL('./stackProcess.js', import.meta.url)));
const [{ url }] = await once(system, 'message');

for (const t of traffic) {
  t.agent = new http.Agent({ keepAlive: true, maxSockets: t.connections });
  t.result = { sent: 0, ok: 0, rejected: 0, errors: 0, waits: [] };
}
const failures = {};

function send({ agent, result, key, users }) {
  const user = `${key}-${(result.sent++ % users) + 1}`;
  const started = performance.now();
  return new Promise((resolve) => {
    const fail = (reason) => {
      result.errors++;
      failures[reason] = (failures[reason] ?? 0) + 1;
      resolve();
    };
    const request = http.request(`${url}/v1/chat`, {
      method: 'POST',
      agent,
      headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
    });
    request.on('error', (err) => fail(err.code ?? err.message));
    request.on('response', (reply) => {
      const wait = performance.now() - started;
      let text = '';
      reply.on('data', (chunk) => (text += chunk));
      reply.on('error', (err) => fail(err.code ?? err.message));
      reply.on('end', () => {
        if (reply.statusCode === 503) result.rejected++;
        else if (reply.statusCode === 200 && text.includes('[DONE]')) {
          result.ok++;
          result.waits.push(wait);
        } else return fail(`status ${reply.statusCode}`);
        resolve();
      });
    });
    request.end(JSON.stringify({ message: 'hi' }));
  });
}

console.log(`Sending traffic for ${seconds} s (${rampSeconds} s ramp-up)...`);
const pending = [];
const begin = performance.now();
let due = 0; // seconds of full-rate traffic that should have been sent by now
let last = 0;
for (let elapsed = 0; elapsed < seconds; ) {
  await sleep(10);
  elapsed = Math.min(seconds, (performance.now() - begin) / 1000);
  due += (elapsed - last) * Math.min(1, 0.2 + (0.8 * elapsed) / rampSeconds);
  last = elapsed;
  for (const t of traffic) while (t.result.sent < due * t.perSecond * scale) pending.push(send(t));
}
await Promise.all(pending);

system.send('report');
const [{ peakOverflow, metrics }] = await once(system, 'message');
traffic.forEach((t) => t.agent.destroy());

const percentile = (list, p) => Math.round(list.sort((a, b) => a - b)[Math.floor((list.length - 1) * p)] ?? 0);
console.table(
  Object.fromEntries(
    traffic.map(({ tier, result: r }) => [
      tier,
      {
        sent: r.sent,
        ok: r.ok,
        rejected: r.rejected,
        errors: r.errors,
        'success %': Number(((100 * r.ok) / r.sent).toFixed(1)),
        'wait p50 ms': percentile(r.waits, 0.5),
        'wait p99 ms': percentile(r.waits, 0.99),
      },
    ]),
  ),
);
console.log(`Overflow workers at peak: ${peakOverflow}`);
if (Object.keys(failures).length) console.log('Errors:', failures);
console.log('Balancer counts:', metrics);
