import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { pruneOutbox } from "@uplifta/outbox";
import { Gauge, type Registry } from "prom-client";
import { checkBalances, checkGifts } from "./balance-check.ts";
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
        const gifts = await checkGifts(pool);
        problems.set({ kind: "gift_mismatch" }, gifts.length);
        lastRun.setToCurrentTime();
        if (mismatches.length > 0 || unbalancedEntries.length > 0 || gifts.length > 0) {
          logger.error(
            {
              mismatch_count: mismatches.length,
              unbalanced_count: unbalancedEntries.length,
              gift_mismatch_count: gifts.length,
              // Enough to start looking; the whole list could be long.
              mismatches: mismatches.slice(0, 20),
              unbalanced_entries: unbalancedEntries.slice(0, 20),
              gift_mismatches: gifts.slice(0, 20),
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
