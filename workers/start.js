// Starts every fake worker listed in the config.
import { defaultConfig } from '../src/config.js';
import { createMockWorker } from './mockWorker.js';

const all = [...Object.values(defaultConfig.pools).flat(), ...defaultConfig.jobWorkers];

for (const { id, url } of all) {
  await createMockWorker({ id, capacity: defaultConfig.slotsPerWorker }).listen(Number(new URL(url).port));
  console.log(`${id} on ${url}`);
}
console.log(`${all.length} workers ready. Press Ctrl+C to stop.`);
