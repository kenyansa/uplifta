/** Milliseconds from `now` to the next time it is `hour` o'clock in UTC. */
export function untilHour(hour: number, now: Date): number {
  const next = new Date(now);
  next.setUTCHours(hour, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/**
 * Runs `task` now and then every day at `hour` UTC. Now as well, because the
 * demo's machine is usually off at night (§14.2). `stop` waits for a run in
 * progress.
 */
export function startDaily(hour: number, task: () => Promise<void>): { stop(): Promise<void> } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let running = Promise.resolve();
  const run = () => {
    running = task().finally(() => {
      if (!stopped) timer = setTimeout(run, untilHour(hour, new Date()));
    });
  };
  run();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
