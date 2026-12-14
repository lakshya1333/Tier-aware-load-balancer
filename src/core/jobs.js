// Long jobs: accept at once, run later on separate workers, let the user collect the result.
import { randomUUID } from 'node:crypto';
import { Pool } from './workerPool.js';

const TIERS = ['enterprise', 'premium', 'free'];

export class JobService {
  constructor(config, now = Date.now) {
    this.rules = config.jobs;
    this.now = now;
    this.pool = new Pool('jobs', config.jobWorkers, config.slotsPerWorker, config.health, now);
    this.queues = { enterprise: [], premium: [], free: [] };
    this.jobs = new Map();
    this.keys = new Map(); // idempotency key -> job id
    this.active = new Map(); // user -> jobs queued or running
    this.dispatched = 0;
  }

  get queued() {
    return TIERS.reduce((sum, t) => sum + this.queues[t].length, 0);
  }

  // Returns { job } or { status, error }.
  submit({ userId, tier, body, idempotencyKey, maxActive }) {
    this.prune();
    const key = idempotencyKey && `${userId}:${idempotencyKey}`;
    if (key && this.keys.has(key)) return { job: this.jobs.get(this.keys.get(key)) };
    if ((this.active.get(userId) ?? 0) >= maxActive) return { status: 429, error: 'too many jobs running' };
    if (this.queued >= this.rules.maxQueued) return { status: 503, error: 'job queue is full' };

    const job = { id: randomUUID(), userId, tier, body, key, state: 'queued', attempts: 0 };
    this.jobs.set(job.id, job);
    if (key) this.keys.set(key, job.id);
    this.active.set(userId, (this.active.get(userId) ?? 0) + 1);
    this.queues[tier].push(job);
    this.drain();
    return { job };
  }

  get(id, userId) {
    const job = this.jobs.get(id);
    return job && job.userId === userId ? job : null;
  }

  // Enterprise first, but every Nth job goes to the lowest tier waiting so none starve.
  next() {
    const order = ++this.dispatched % this.rules.lowerTierEvery === 0 ? [...TIERS].reverse() : TIERS;
    const tier = order.find((t) => this.queues[t].length > 0);
    return this.queues[tier].shift();
  }

  drain() {
    while (this.queued > 0) {
      const worker = this.pool.pick();
      if (!worker) return;
      worker.inFlight++;
      this.run(this.next(), worker);
    }
  }

  async run(job, worker) {
    job.state = 'running';
    job.attempts++;
    try {
      const reply = await fetch(`${worker.url}/run`, {
        method: 'POST',
        body: job.body,
        signal: AbortSignal.timeout(this.rules.timeoutMs),
      });
      if (!reply.ok) throw new Error(`worker replied ${reply.status}`);
      job.result = await reply.json();
      worker.recordSuccess();
      this.finish(job, 'done');
    } catch {
      worker.recordFailure();
      if (job.attempts < 2) {
        job.state = 'queued';
        this.queues[job.tier].unshift(job);
      } else {
        this.finish(job, 'failed');
      }
    } finally {
      worker.inFlight--;
      this.drain();
    }
  }

  finish(job, state) {
    job.state = state;
    job.finishedAt = this.now();
    delete job.body;
    const left = this.active.get(job.userId) - 1;
    if (left === 0) this.active.delete(job.userId);
    else this.active.set(job.userId, left);
  }

  // Old results are dropped so memory does not grow forever.
  prune() {
    for (const [id, job] of this.jobs) {
      if (job.finishedAt === undefined || this.now() - job.finishedAt < this.rules.keepResultMs) continue;
      this.jobs.delete(id);
      if (job.key) this.keys.delete(job.key);
    }
  }
}
