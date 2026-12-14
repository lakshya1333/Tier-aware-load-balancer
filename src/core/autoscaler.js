// Adds overflow workers when pressure is high and drains them when it falls.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const workerScript = fileURLToPath(new URL('../../workers/mockWorker.js', import.meta.url));

// Learning version of "start a container": start a local worker process.
export function processProvisioner(slotsPerWorker) {
  const children = new Map();
  let count = 0;
  return {
    start: () =>
      new Promise((resolve, reject) => {
        const id = `overflow-extra-${++count}`;
        const child = fork(workerScript, [id, String(slotsPerWorker)]);
        child.once('message', ({ url }) => {
          children.set(id, child);
          resolve({ id, url });
        });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`${id} exited with code ${code}`)));
      }),
    stop: (id) => {
      children.get(id)?.kill();
      children.delete(id);
    },
    stopAll: () => {
      children.forEach((child) => child.kill());
      children.clear();
    },
  };
}

export class Autoscaler {
  constructor(router, rules, provisioner, now = Date.now) {
    this.pool = router.pools.overflow;
    this.router = router;
    this.rules = rules;
    this.provisioner = provisioner;
    this.now = now;
    this.lastUp = -Infinity;
    this.calmSince = null;
    this.starting = false;
    this.added = [];
  }

  async tick(pressure = this.router.pressure) {
    this.removeDrained();
    const active = this.pool.workers.filter((w) => w.state !== 'draining').length;

    if (pressure >= this.rules.upAt) {
      this.calmSince = null;
      if (this.starting || active >= this.rules.maxWorkers || this.now() - this.lastUp < this.rules.upCooldownMs) return;
      this.starting = true;
      this.lastUp = this.now();
      try {
        const spec = await this.provisioner.start();
        this.pool.add(spec);
        this.added.push(spec.id);
      } catch (err) {
        console.error('could not add an overflow worker:', err.message);
      } finally {
        this.starting = false;
      }
    } else if (pressure < this.rules.downAt) {
      this.calmSince ??= this.now();
      if (this.now() - this.calmSince < this.rules.downAfterMs || active <= this.rules.minWorkers) return;
      const id = this.added.pop(); // only remove workers we started ourselves
      const worker = this.pool.workers.find((w) => w.id === id);
      if (worker) worker.state = 'draining';
      this.calmSince = this.now();
    } else {
      this.calmSince = null;
    }
  }

  // A draining worker is stopped only after its last request has finished.
  removeDrained() {
    for (const worker of this.pool.workers.filter((w) => w.state === 'draining' && w.inFlight === 0)) {
      this.provisioner.stop(worker.id);
      this.pool.remove(worker.id);
    }
  }
}
