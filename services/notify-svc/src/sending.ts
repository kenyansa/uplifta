// What emails and text messages have in common: they wait in a table, and
// workers send what is due.
import type { Logger } from "@uplifta/logger";

/** Together with the waits below: for about two days. */
export const MAX_ATTEMPTS = 50;
/** Longer than one try can take, so no other worker sends it meanwhile. */
export const CLAIM_SECONDS = 120;
/** After this many tries, in seconds. */
export const waitAfter = (attempts: number): number => Math.min(10 * 2 ** attempts, 3600);

/**
 * Calls `sendNext` until it says that nothing is due, and looks again every
 * second. `stop` lets those in hand finish.
 */
export function startSending(
  logger: Logger,
  sendNext: () => Promise<boolean>,
  { atOnce = 1, everyMs = 1000 } = {},
): { stop(): Promise<void> } {
  let stopped = false;
  let running = Promise.resolve();
  let timer: NodeJS.Timeout;
  const worker = async () => {
    try {
      while (!stopped && (await sendNext()));
    } catch (error) {
      logger.error({ err: error }, "could not look for messages to send");
    }
  };
  const run = async () => {
    await Promise.all(Array.from({ length: atOnce }, worker));
    if (!stopped) schedule();
  };
  const schedule = () => {
    timer = setTimeout(() => {
      running = run();
    }, everyMs);
  };
  schedule();
  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
