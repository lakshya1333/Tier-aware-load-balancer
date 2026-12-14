const LATENCY_FLOOR_MS = 50; // differences below this are noise

// Workers, the slots they are using, and their health state.
export class Worker {
  constructor({ id, url }, slots, health, now) {
    this.id = id;
    this.url = url;
    this.slots = slots;
    this.health = health;
    this.now = now;
    this.state = 'healthy'; // healthy | unhealthy | recovering | draining
    this.inFlight = 0;
    // Counted separately: a passing /health call must not erase failures seen on real requests.
    this.failures = { traffic: 0, check: 0 };
    this.successes = 0;
    this.downSince = 0;
    this.latencyMs = undefined; // moving average of time to first reply
  }

  // Moves unhealthy -> recovering once the cooldown has passed.
  refresh() {
    if (this.state === 'unhealthy' && this.now() - this.downSince >= this.health.cooldownMs) {
      this.state = 'recovering';
      this.successes = 0;
    }
  }

  canTake() {
    this.refresh();
    if (this.state === 'healthy') return this.inFlight < this.slots;
    if (this.state === 'recovering') return this.inFlight === 0; // one trial request at a time
    return false;
  }

  recordSuccess(latencyMs, source = 'traffic') {
    if (latencyMs !== undefined) {
      this.latencyMs = this.latencyMs === undefined ? latencyMs : this.latencyMs * 0.8 + latencyMs * 0.2;
    }
    this.failures[source] = 0;
    if (this.state === 'recovering' && ++this.successes >= this.health.successesToRecover) this.state = 'healthy';
  }

  recordFailure(source = 'traffic') {
    if (this.state === 'draining' || this.state === 'unhealthy') return;
    this.successes = 0;
    if (this.state === 'recovering' || ++this.failures[source] >= this.health.failuresToEject) {
      this.state = 'unhealthy';
      this.downSince = this.now();
      this.failures = { traffic: 0, check: 0 };
    }
  }
}

export class Pool {
  constructor(name, specs, slotsPerWorker, health, now = Date.now) {
    this.name = name;
    this.slotsPerWorker = slotsPerWorker;
    this.health = health;
    this.now = now;
    this.freeInFlight = 0;
    this.workers = specs.map((spec) => new Worker(spec, slotsPerWorker, health, now));
  }

  add(spec) {
    this.workers.push(new Worker(spec, this.slotsPerWorker, this.health, this.now));
  }

  remove(id) {
    this.workers = this.workers.filter((w) => w.id !== id);
  }

  // Slots on healthy workers only, so failures raise the load level by themselves.
  get slots() {
    return this.workers.filter((w) => w.state === 'healthy').length * this.slotsPerWorker;
  }

  get inFlight() {
    return this.workers.reduce((sum, w) => sum + w.inFlight, 0);
  }

  get status() {
    this.workers.forEach((w) => w.refresh());
    const active = this.workers.filter((w) => w.state !== 'draining');
    const healthy = active.filter((w) => w.state === 'healthy').length;
    if (healthy === 0) return 'down';
    return healthy / active.length >= 0.7 ? 'healthy' : 'degraded';
  }

  // Pick two candidates at random, keep the better one.
  pick(exclude, random = Math.random) {
    const candidates = this.workers.filter((w) => w !== exclude && w.canTake());
    if (candidates.length === 0) return null;
    // A recovering worker needs its trial request, or it could never recover.
    const trial = candidates.find((w) => w.state === 'recovering');
    if (trial) return trial;
    if (candidates.length === 1) return candidates[0];
    const i = Math.floor(random() * candidates.length);
    let j = Math.floor(random() * (candidates.length - 1));
    if (j >= i) j++;
    const score = (w) => (w.inFlight + 1) * Math.max(w.latencyMs ?? 0, LATENCY_FLOOR_MS);
    return score(candidates[i]) <= score(candidates[j]) ? candidates[i] : candidates[j];
  }
}
