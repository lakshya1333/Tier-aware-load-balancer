// Active health checks: asks every worker "are you alive?" on a timer.
// (Passive checks happen on real traffic, where the proxy result is recorded.)
export function startHealthChecker(router, config) {
  const check = async (worker) => {
    worker.refresh();
    if (worker.state === 'unhealthy' || worker.state === 'draining') return;
    try {
      const reply = await fetch(`${worker.url}/health`, { signal: AbortSignal.timeout(config.health.timeoutMs) });
      await reply.arrayBuffer();
      if (reply.ok) worker.recordSuccess(undefined, 'check');
      else worker.recordFailure('check');
    } catch {
      worker.recordFailure('check');
    }
  };
  const checkAll = () => Promise.all(router.workers.map(check));
  const timer = setInterval(checkAll, config.health.intervalMs);
  timer.unref();
  return { checkAll, stop: () => clearInterval(timer) };
}
