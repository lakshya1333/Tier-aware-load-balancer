import { createBalancer } from './server.js';

const balancer = createBalancer();
console.log(`Load balancer on ${await balancer.start()}`);

// Ctrl+C: stop taking requests, let active replies finish, then exit. A second Ctrl+C quits at once.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    console.log('Finishing active replies... press Ctrl+C again to quit now.');
    await balancer.stop();
    process.exit(0);
  });
}
