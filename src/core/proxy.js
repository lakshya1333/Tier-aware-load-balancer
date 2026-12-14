// Forwards one request to one worker and streams the reply to the client.
import http from 'node:http';

// Reuse connections to workers instead of opening one per request. Idle ones are dropped after 4 s,
// before the worker closes them (5 s), so a request is never sent into a closing connection.
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity, timeout: 4_000 });

/**
 * Resolves with { outcome, ttfbMs } and never rejects. Outcomes:
 *   ok          reply delivered
 *   refused     could not connect: the worker did not get the request (safe to retry)
 *   busy        worker is full: it did not process the request (safe to retry)
 *   error       worker failed
 *   timeout     worker was too slow
 *   client_gone the client disconnected or stopped reading (not the worker's fault)
 *   too_long    still streaming at the total time limit: cut off, but the worker did nothing wrong
 * Unless the outcome is ok, nothing has been sent to the client if res.headersSent is false.
 */
export function forward({ url, method = 'POST', headers = {}, body, res, timeouts }) {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve({ outcome: 'client_gone' });

    const started = Date.now();
    let ttfbMs;
    let done = false;
    let idleTimer;

    const upstream = http.request(url, { method, headers, agent });

    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(firstByteTimer);
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
      res.off('close', onClientClose);
      if (outcome !== 'ok') {
        upstream.destroy();
        // A half-sent stream cannot be repaired: cut it so the client knows.
        if (res.headersSent && !res.writableEnded) res.destroy();
      }
      resolve({ outcome, ttfbMs });
    };

    const onClientClose = () => finish(res.writableFinished ? 'ok' : 'client_gone');
    const firstByteTimer = setTimeout(() => finish('timeout'), timeouts.firstByteMs);
    // A worker that stalls is caught by the first byte and idle timers. One that is still streaming
    // here has a long reply or a slow reader, so it is not marked as failed.
    const totalTimer = setTimeout(() => finish(res.headersSent ? 'too_long' : 'timeout'), timeouts.totalMs);
    // If the client is reading too slowly, the silence is not the worker's fault.
    const restartIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(res.writableNeedDrain ? 'client_gone' : 'timeout'), timeouts.idleMs);
    };

    res.on('close', onClientClose);
    upstream.on('error', (err) => finish(err.code === 'ECONNREFUSED' ? 'refused' : 'error'));

    upstream.on('response', (reply) => {
      clearTimeout(firstByteTimer);
      ttfbMs = Date.now() - started;
      if (reply.headers['x-worker-busy']) {
        reply.resume();
        return finish('busy');
      }
      if (reply.statusCode >= 500) {
        reply.resume();
        return finish('error');
      }

      const { connection, 'keep-alive': keepAlive, ...replyHeaders } = reply.headers;
      res.writeHead(reply.statusCode, replyHeaders);
      res.flushHeaders();
      restartIdleTimer();
      reply.on('data', restartIdleTimer);
      reply.on('error', () => finish('error'));
      reply.on('aborted', () => finish('error'));
      reply.pipe(res); // pipe() slows the worker down when the client is slow
      res.once('finish', () => finish('ok'));
    });

    upstream.end(body);
  });
}
