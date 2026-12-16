// What happens without anybody asking: charging monthly gifts, and finding
// out about payments whose webhook never came.
import { setTimeout as sleep } from "node:timers/promises";
import { advance, reload, sendRefund, syncDispute, type Engine } from "./donations.ts";
import type { GatewayName } from "./gateway.ts";
import { nextDueDonation } from "./monthly.ts";
import { screenLate } from "./screening.ts";

const BATCH = 10;
/** Waits between looks at one thing: 30 s, then twice as long each time, up to an hour. */
const NEXT_CHECK = `now() + make_interval(secs => least(30 * 2 ^ least(checks, 10), 3600))`;
/** A paid gift is only checked again for its saved card. If none comes, stop. */
const CHECKS_WHEN_PAID = 10;

async function claim(
  engine: Engine,
  table: "donations" | "refunds" | "screenings",
): Promise<string[]> {
  // Claiming sets the next check, so a crash or another instance neither
  // loses the work nor does it at the same time.
  const { rows } = await engine.pool.query<{ id: string }>(
    `UPDATE ${table} SET checks = checks + 1, check_after = ${NEXT_CHECK}
     WHERE id IN (SELECT id FROM ${table} WHERE check_after <= now()
                  ORDER BY check_after LIMIT ${String(BATCH)} FOR UPDATE SKIP LOCKED)
     RETURNING id`,
  );
  return rows.map((row) => row.id);
}

/** One round of everything that is due. One failure does not stop the others. */
export async function runDue(engine: Engine): Promise<void> {
  const { pool, logger } = engine;
  const attempt = async (what: string, id: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      logger.error({ err: error, [what]: id }, `could not settle a ${what}; will try again`);
    }
  };

  try {
    for (let n = 0; n < BATCH; n++) {
      const id = await nextDueDonation(pool);
      if (id === undefined) break;
      await attempt("donation", id, () => advance(engine, id));
    }
  } catch (error) {
    // Payments already under way must be looked after all the same.
    logger.error({ err: error }, "could not start the monthly gifts that are due");
  }
  for (const id of await claim(engine, "donations")) {
    await attempt("donation", id, () => advance(engine, id));
  }
  await pool.query(
    `UPDATE donations SET check_after = NULL
     WHERE check_after IS NOT NULL AND checks >= $1
       AND status IN ('succeeded', 'refund_pending', 'refunded', 'disputed')`,
    [CHECKS_WHEN_PAID],
  );
  for (const id of await claim(engine, "refunds")) {
    await attempt("refund", id, async () => {
      await sendRefund(engine, id);
    });
  }
  for (const id of await claim(engine, "screenings")) {
    await attempt("screening", id, () => screenLate(engine, id, (gift) => reload(pool, gift)));
  }
  await forgetCards(engine);
}

/** We keep no card that we will not charge again. */
async function forgetCards({ pool, gateways, logger }: Engine): Promise<void> {
  const { rows } = await pool.query<{ id: string; gateway: GatewayName; card_token: string }>(
    `SELECT id, gateway, card_token FROM monthly_gifts
     WHERE status <> 'active' AND card_token IS NOT NULL ORDER BY random() LIMIT ${String(BATCH)}`,
  );
  for (const { id, gateway, card_token } of rows) {
    try {
      await gateways[gateway].forgetCard(card_token);
      await pool.query("UPDATE monthly_gifts SET card_token = NULL WHERE id = $1", [id]);
    } catch (error) {
      logger.warn({ err: error, monthly_gift_id: id }, "could not remove a saved card yet");
    }
  }
}

const DISPUTES_OF_DAYS = 30;

/** Finds disputes whose webhook was lost. */
export async function checkDisputes(engine: Engine): Promise<void> {
  const since = new Date(Date.now() - DISPUTES_OF_DAYS * 24 * 3600 * 1000);
  for (const gateway of Object.values(engine.gateways)) {
    for (const reference of await gateway.recentDisputes(since)) {
      try {
        await syncDispute(engine, gateway, reference);
      } catch (error) {
        engine.logger.error({ err: error, dispute: reference }, "could not settle a dispute");
      }
    }
  }
}

/** Runs `runDue` every few seconds. `stop` waits for the round in hand. */
export function startJobs(engine: Engine, everyMs = 5000): { stop(): Promise<void> } {
  const stopping = new AbortController();
  const running = (async () => {
    while (!stopping.signal.aborted) {
      await runDue(engine).catch((error: unknown) => {
        engine.logger.error({ err: error }, "payment jobs failed");
      });
      await sleep(everyMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  })();
  return {
    async stop() {
      stopping.abort();
      await running;
    },
  };
}
