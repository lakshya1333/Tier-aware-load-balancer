// A fake chatbot worker. It answers slowly, streams its reply, and can be told to fail.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export function createMockWorker({ id = 'worker', capacity = 20, chunks = 5, chunkDelayMs = 100 } = {}) {
  const state = { inFlight: 0, served: 0, down: false, fail: false, chunks, chunkDelayMs, lastHeaders: {} };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => (body += part));
    req.on('end', () => handle(req, res, body));
  });

  function handle(req, res, body) {
    if (req.url === '/admin') {
      Object.assign(state, JSON.parse(body || '{}'));
      return sendJson(res, 200, { ok: true });
    }
    if (state.down) return req.socket.destroy(); // behaves like a crashed server
    if (req.url === '/health') return sendJson(res, state.fail ? 500 : 200, { id, inFlight: state.inFlight });
    if (state.fail) return sendJson(res, 500, { error: 'worker failure' });
    if (state.inFlight >= capacity) {
      res.setHeader('x-worker-busy', '1');
      return sendJson(res, 503, { error: 'busy' });
    }

    state.inFlight++;
    state.served++;
    state.lastHeaders = req.headers;
    // "close" fires once, both when we finish and when the caller goes away.
    let timer;
    res.on('close', () => {
      clearTimeout(timer);
      state.inFlight--;
    });

    if (req.url === '/run') {
      // Long job: one reply at the end.
      timer = setTimeout(() => sendJson(res, 200, { worker: id, result: `done: ${body}` }), state.chunks * state.chunkDelayMs);
      return;
    }

    // Chat: Server-Sent Events. A lower x-max-chunks gives a shorter reply.
    const limit = Number(req.headers['x-max-chunks']) || state.chunks;
    const total = Math.min(state.chunks, limit);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-worker-id': id });
    let sent = 0;
    const next = () => {
      sent++;
      res.write(`data: {"worker":"${id}","chunk":${sent}}\n\n`);
      if (sent >= total) return res.end('data: [DONE]\n\n');
      timer = setTimeout(next, state.chunkDelayMs);
    };
    timer = setTimeout(next, state.chunkDelayMs);
  }

  return {
    id,
    state,
    server,
    listen: (port = 0) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Run as its own process: used by the autoscaler to add an overflow worker.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const worker = createMockWorker({ id: process.argv[2], capacity: Number(process.argv[3]) || 20 });
  const url = await worker.listen(Number(process.argv[4]) || 0);
  if (process.send) {
    process.on('SIGINT', () => {}); // the balancer decides when to stop us
    process.send({ url });
    process.on('disconnect', () => process.exit(0));
  } else {
    console.log(`${worker.id} on ${url}`);
  }
}
