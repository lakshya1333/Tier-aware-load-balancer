// Starts fake workers and a balancer on random ports, for tests and load tests.
import { defaultConfig } from '../src/config.js';
import { createBalancer } from '../src/server.js';
import { createMockWorker } from '../workers/mockWorker.js';

export async function startStack({ sizes = { priority: 3, standard: 4, overflow: 2 }, jobWorkers = 2, worker = {}, config = {} } = {}) {
  const mocks = {};
  const start = async (name, count, slots) =>
    Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const id = `${name}-${i + 1}`;
        mocks[id] = createMockWorker({ id, capacity: slots, ...worker });
        return { id, url: await mocks[id].listen() };
      }),
    );

  const slots = config.slotsPerWorker ?? defaultConfig.slotsPerWorker;
  const full = {
    ...defaultConfig,
    shutdownGraceMs: 500,
    scaling: { ...defaultConfig.scaling, enabled: false },
    ...config,
    pools: {
      priority: await start('priority', sizes.priority, slots),
      standard: await start('standard', sizes.standard, slots),
      overflow: await start('overflow', sizes.overflow, slots),
    },
    jobWorkers: await start('job', jobWorkers, slots),
  };
  const balancer = createBalancer(full);
  const url = await balancer.start(0);

  return {
    url,
    balancer,
    mocks,
    send: (key, { path = '/v1/chat', headers = {}, ...options } = {}) =>
      fetch(url + path, {
        method: 'POST',
        body: JSON.stringify({ message: 'hi' }),
        ...options,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      }),
    stop: async () => {
      await balancer.stop();
      await Promise.all(Object.values(mocks).map((m) => m.close()));
    },
  };
}
