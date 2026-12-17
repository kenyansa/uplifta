import { setTimeout as sleep } from "node:timers/promises";

/** Does `work` again and again, one at a time: every `everyMs`, and soon after `wake()`. */
export function startRounds(
  everyMs: number,
  work: () => Promise<void>,
): { wake: () => void; stop: () => Promise<void> } {
  let stopped = false;
  let woken = false;
  let nap = new AbortController();
  // Both change while we wait, which the type checker does not see.
  const isStopped = () => stopped;
  const isWoken = () => woken;
  const running = (async () => {
    while (!isStopped()) {
      woken = false;
      await work();
      // Woken while it worked: it may have missed what is new.
      if (isWoken() || isStopped()) continue;
      nap = new AbortController();
      await sleep(everyMs, undefined, { signal: nap.signal }).catch(() => undefined);
    }
  })();
  const wake = () => {
    woken = true;
    nap.abort();
  };
  return {
    wake,
    async stop() {
      stopped = true;
      wake();
      await running;
    },
  };
}
