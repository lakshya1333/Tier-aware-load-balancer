// The load balancer: connects every part into the request flow from docs/architecture.md.
import { randomUUID } from 'node:crypto';
import express from 'express';
import { defaultConfig } from './config.js';
import { Autoscaler, processProvisioner } from './core/autoscaler.js';
import { startHealthChecker } from './core/healthChecker.js';
import { JobService } from './core/jobs.js';
import { PriorityQueue } from './core/priorityQueue.js';
import { forward } from './core/proxy.js';
import { Router } from './core/router.js';
import { Admission } from './middleware/admission.js';
import { RateLimiter } from './middleware/rateLimit.js';

export function createBalancer(config = defaultConfig, { provisioner } = {}) {
  const router = new Router(config);
  const admission = new Admission(config.shedding);
  const limiter = new RateLimiter();
  const jobs = new JobService(config);
  const queue = new PriorityQueue(config.queue, (tier) => router.acquire(tier, { pressure: admission.pressure }));
  const workerSource = provisioner ?? processProvisioner(config.slotsPerWorker);
  const autoscaler = new Autoscaler(router, config.scaling, workerSource);
  const metrics = Object.fromEntries(
    ['enterprise', 'premium', 'free'].map((t) => [t, { requests: 0, ok: 0, shed: 0, rateLimited: 0, failed: 0, retried: 0 }]),
  );

  function refreshPressure() {
    const slow = [...router.pools.standard.workers, ...router.pools.overflow.workers]
      .filter((w) => w.inFlight > 0 && w.state === 'healthy')
      .map((w) => w.latencyMs ?? 0);
    const latency = slow.length ? slow.reduce((a, b) => a + b, 0) / slow.length : 0;
    return admission.update(router.pressure, latency);
  }

  const reject = (res, status, error, retryAfter) => {
    if (res.destroyed) return;
    if (retryAfter) res.set('Retry-After', String(retryAfter));
    res.status(status).json({ error });
  };

  let draining = false; // true once shutdown has started

  // Step 1 and 2: who is calling, and are they sending too fast?
  function guard(req, res, next) {
    if (draining) {
      res.set('Connection', 'close');
      return reject(res, 503, 'shutting down, please retry', 1);
    }
    const ip = req.socket.remoteAddress;
    if (config.rateLimits.blockedIps.includes(ip)) return reject(res, 403, 'blocked');
    const byIp = limiter.consume(`ip:${ip}`, config.rateLimits.ipPerMinute);
    if (!byIp.ok) return reject(res, 429, 'too many requests from this address', byIp.retryAfter);

    const key = req.get('authorization')?.replace(/^Bearer\s+/i, '');
    const user = config.apiKeys.get(key);
    if (!user) return reject(res, 401, 'missing or unknown API key');
    req.user = user;
    next();
  }

  function rateLimit(req, res, next) {
    const { userId, tier, org } = req.user;
    let result = limiter.consume(`user:${userId}`, config.rateLimits[tier].perMinute);
    if (result.ok && org) result = limiter.consume(`org:${org}`, config.rateLimits.orgPerMinute);
    if (!result.ok) {
      metrics[tier].rateLimited++;
      return reject(res, 429, 'rate limit exceeded', result.retryAfter);
    }
    next();
  }

  async function chat(req, res) {
    const { userId, tier } = req.user;
    const count = metrics[tier];
    count.requests++;

    const closeStream = limiter.openStream(userId, config.rateLimits[tier].streams);
    if (!closeStream) {
      count.rateLimited++;
      return reject(res, 429, 'too many replies streaming at once', 1);
    }
    const left = new AbortController();
    res.on('close', () => left.abort());

    let lease;
    try {
      // Step 3: is the system too busy for this tier?
      refreshPressure();
      const canBorrow =
        router.allows('premium', router.pools.priority, { isJob: false }) && router.pools.priority.workers.some((w) => w.canTake());
      const decision = admission.decide(tier, userId, { canBorrow });
      if (!decision.accept) {
        count.shed++;
        return reject(res, 503, 'busy, please retry shortly', 5);
      }

      // Step 4 and 5: find a slot, or wait in line.
      if (!queue.hasWaitingAtOrAbove(tier)) lease = router.acquire(tier, { pressure: admission.pressure });
      lease ??= await queue.wait(tier, left.signal);
      if (!lease) {
        count.shed++;
        return reject(res, 503, 'busy, please retry shortly', 2);
      }

      // Step 6: forward. Only our own headers reach the worker.
      const headers = {
        'content-type': req.get('content-type') ?? 'application/json',
        accept: 'text/event-stream',
        'x-request-id': randomUUID(),
        'x-user-id': userId,
        'x-tier': tier,
        ...(decision.maxChunks && { 'x-max-chunks': decision.maxChunks }),
      };
      const body = Buffer.isBuffer(req.body) ? req.body : undefined;

      for (let attempt = 1; ; attempt++) {
        const { worker } = lease;
        res.setHeader('x-pool', lease.pool);
        const { outcome, ttfbMs } = await forward({ url: `${worker.url}/chat`, headers, body, res, timeouts: config.timeouts });

        if (outcome === 'ok') worker.recordSuccess(ttfbMs);
        else if (outcome === 'refused' || outcome === 'error' || outcome === 'timeout') worker.recordFailure();
        lease.release();

        if (outcome === 'ok') return void count.ok++;
        if (outcome === 'client_gone') return;
        // Retry once, only when the worker certainly did not process the message.
        if ((outcome === 'refused' || outcome === 'busy') && attempt === 1) {
          lease = router.acquire(tier, { exclude: worker, pressure: admission.pressure });
          if (lease) {
            count.retried++;
            continue;
          }
        }
        count.failed++;
        if (res.headersSent) return;
        if (outcome === 'timeout') return reject(res, 504, 'worker did not answer in time');
        if (outcome === 'busy') return reject(res, 503, 'busy, please retry shortly', 2);
        return reject(res, 502, 'worker failed');
      }
    } finally {
      lease?.release();
      closeStream();
      queue.drain();
    }
  }

  function submitJob(req, res) {
    const { userId, tier } = req.user;
    const { job, status, error } = jobs.submit({
      userId,
      tier,
      body: Buffer.isBuffer(req.body) ? req.body.toString() : '',
      idempotencyKey: req.get('idempotency-key'),
      maxActive: config.rateLimits[tier].jobs,
    });
    if (error) return reject(res, status, error, 5);
    res.status(202).json({ jobId: job.id, state: job.state });
  }

  function getJob(req, res) {
    const job = jobs.get(req.params.id, req.user.userId);
    if (!job) return reject(res, 404, 'no such job');
    res.json({ jobId: job.id, state: job.state, result: job.result });
  }

  const app = express();
  app.disable('x-powered-by');
  const rawBody = express.raw({ type: () => true, limit: config.maxBodyBytes });

  app.post('/v1/chat', guard, rateLimit, rawBody, chat);
  app.post('/v1/jobs', guard, rateLimit, rawBody, submitJob);
  app.get('/v1/jobs/:id', guard, getJob);

  app.get('/status', (req, res) => {
    refreshPressure();
    const describe = (pool) => ({
      status: pool.status,
      inFlight: pool.inFlight,
      slots: pool.slots,
      workers: pool.workers.map((w) => ({ id: w.id, state: w.state, inFlight: w.inFlight })),
    });
    res.json({
      pressure: Number(admission.pressure.toFixed(2)),
      pools: Object.fromEntries(Object.entries(router.pools).map(([name, pool]) => [name, describe(pool)])),
      queue: queue.lengths,
      jobs: { ...describe(jobs.pool), queued: jobs.queued },
    });
  });
  app.get('/metrics', (req, res) => res.json(metrics));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (!err.status) console.error(err);
    reject(res, err.status ?? 500, err.status ? err.message : 'internal error');
  });

  let server;
  let health;
  let timers = [];
  let scaleTimer;
  let stopping;

  // Take no new work, let active replies finish, then clean up. Anything still open after
  // the grace period is cut off.
  async function shutdown() {
    draining = true;
    clearInterval(scaleTimer);
    if (server) {
      await new Promise((resolve) => {
        // A connection becomes idle when its reply ends: close it so shutdown is not held up.
        const sweep = setInterval(() => server.closeIdleConnections(), 100);
        const force = setTimeout(() => server.closeAllConnections(), config.shutdownGraceMs);
        server.close(() => {
          clearInterval(sweep);
          clearTimeout(force);
          resolve();
        });
      });
    }
    // Only now stop the queue timer, health checks and extra workers: active replies needed them.
    timers.forEach(clearInterval);
    health?.stop();
    workerSource.stopAll?.();
  }

  return {
    app,
    router,
    admission,
    autoscaler,
    jobs,
    metrics,
    async start(port = config.port) {
      health = startHealthChecker(
        {
          get workers() {
            return [...router.workers, ...jobs.pool.workers];
          },
        },
        config,
      );
      timers = [
        setInterval(() => {
          refreshPressure();
          queue.drain();
          jobs.drain();
        }, 100),
      ];
      if (config.scaling.enabled) {
        scaleTimer = setInterval(() => autoscaler.tick(), config.scaling.checkEveryMs);
      }
      await new Promise((resolve, reject) => {
        server = app.listen(port, config.host, config.backlog, (err) => (err ? reject(err) : resolve()));
      });
      return `http://${config.host}:${server.address().port}`;
    },
    stop: () => (stopping ??= shutdown()),
  };
}
