import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { pruneOutbox } from "@uplifta/outbox";
import { Gauge, type Registry } from "prom-client";
import { checkBalances } from "./balance-check.ts";
import { snapshotRates, type FxRateProvider } from "./fx.ts";

const OUTBOX_RETENTION_DAYS = 30;

export interface NightlyOptions {
  pool: Pool;
  logger: Logger;
  registry: Registry;
  /** Fetches the day's rates. Without one, the seeded rates stay in use. */
  rates?: FxRateProvider | undefined;
}

/**
 * The ledger's daily work. One job failing does not stop the others, and a
 * problem with the books is an error in the logs and a number in Prometheus.
 */
export function createNightly({ pool, logger, registry, rates }: NightlyOptions) {
  const problems = new Gauge({
    name: "ledger_balance_check_problems",
    help: "Problems the last balance check found; anything but 0 means the books are wrong",
    labelNames: ["kind"] as const,
    registers: [registry],
  });
  const lastRun = new Gauge({
    name: "ledger_balance_check_timestamp_seconds",
    help: "When the balance check last finished",
    registers: [registry],
  });

  const jobs: [name: string, run: () => Promise<void>][] = [
    [
      "balance check",
      async () => {
        const { mismatches, unbalancedEntries } = await checkBalances(pool);
        problems.set({ kind: "balance_mismatch" }, mismatches.length);
        problems.set({ kind: "unbalanced_entry" }, unbalancedEntries.length);
        lastRun.setToCurrentTime();
        if (mismatches.length > 0 || unbalancedEntries.length > 0) {
          logger.error(
            {
              mismatch_count: mismatches.length,
              unbalanced_count: unbalancedEntries.length,
              // Enough to start looking; the whole list could be long.
              mismatches: mismatches.slice(0, 20),
              unbalanced_entries: unbalancedEntries.slice(0, 20),
            },
            "the ledger's balances are wrong",
          );
        } else {
          logger.info("the ledger's balances are right");
        }
      },
    ],
    [
      "fx rates",
      async () => {
        if (rates === undefined) return;
        const added = await snapshotRates(pool, rates);
        logger.info({ source: rates.name, added }, "fx rates saved");
      },
    ],
    [
      "outbox pruning",
      async () => {
        await pruneOutbox(pool, { retentionDays: OUTBOX_RETENTION_DAYS });
      },
    ],
  ];

  return async function runNightly(): Promise<void> {
    for (const [job, run] of jobs) {
      try {
        await run();
      } catch (error) {
        logger.error({ err: error, job }, "nightly job failed");
      }
    }
  };
}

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
