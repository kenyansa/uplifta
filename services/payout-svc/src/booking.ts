// What became of the money, told to the ledger (LED-5): a payment that arrived
// leaves the programme's reserve and the rail's float, one that was given up
// goes back to the fund (D27). When nothing of a batch is left open, it ends.
import type { Rail } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { FUND_CURRENCY, PRODUCER, lockBatch, move, type Actor } from "./batches.ts";
import { Refusal } from "./http.ts";
import type { Ledger } from "./peers.ts";
import { moveTransfer, moveTransfers, transfersById } from "./transfers.ts";

const SELF: Actor = { type: "service", id: PRODUCER };

export interface BookingDependencies {
  pool: Pool;
  logger: Logger;
  ledger: Pick<Ledger, "settle" | "settleMany" | "release">;
}

const AT_ONCE = 8;
/** Payments the ledger books in one go: they all change the same two balances. */
const TOGETHER = 100;

/** Only a person gives a payment up: any other failure may still be paid. */
const GIVEN_UP = "status = 'failed' AND reason = 'resolved_not_paid'";
const DUE = "(book_after IS NULL OR book_after <= now())";
/** What waits to be booked. */
const TO_BOOK = `(status = 'confirmed' OR (${GIVEN_UP})) AND ${DUE}`;

/** Books everything that has ended, and then ends batches. */
export async function bookRound(dependencies: BookingDependencies): Promise<void> {
  const { pool, logger } = dependencies;
  const refused = new Map<string, { rail: Rail; code: string; payments: number }>();
  // First those that were paid, together. If the ledger will not have them all,
  // one may be to blame: then each is asked about by itself.
  const alone: string[] = [];
  let answers = true;
  const unsure = (error: unknown, about: object) => {
    // No answer, so it may be booked: the same question again, later.
    logger.warn({ err: error, ...about }, "could not book a payment; will retry");
    answers = false;
  };
  const groups = await pool.query<{ batchId: string; rail: Rail }>(
    `SELECT DISTINCT batch_id AS "batchId", rail FROM transfers
      WHERE status = 'confirmed' AND ${DUE}`,
  );
  for (const group of groups.rows) {
    try {
      let more = answers;
      while (more) {
        const { found, left } = await bookTogether(dependencies, group);
        alone.push(...left);
        more = found === TOGETHER && left.length === 0;
      }
    } catch (error) {
      unsure(error, { batch_id: group.batchId, rail: group.rail });
    }
  }
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM transfers WHERE ${GIVEN_UP} AND ${DUE} ORDER BY id LIMIT 200`,
  );
  alone.push(...rows.map(({ id }) => id));
  const worker = async () => {
    for (let id = alone.shift(); id !== undefined && answers; id = alone.shift()) {
      try {
        const news = await book(dependencies, id);
        if (news === undefined) continue;
        const key = `${news.rail} ${news.code}`;
        refused.set(key, { ...news, payments: (refused.get(key)?.payments ?? 0) + 1 });
      } catch (error) {
        unsure(error, { transfer_id: id });
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  // Mostly a float that has to be filled up. The beneficiaries have the money all the same.
  for (const what of refused.values()) logger.error(what, "the ledger refused to book payments");
  await endBatches(pool);
}

/** What the ledger is told of a transfer, and the attempt that ended it. */
const MONEY = `t.fund_amount AS "fundAmount", b.fx_rate_id AS "fxRateId",
  (SELECT a.id FROM transfer_attempts a
    WHERE a.transfer_id = t.id AND (a.rail_id IS NOT NULL OR t.status = 'failed')
    ORDER BY a.status = 'confirmed' DESC, a.number DESC LIMIT 1) AS "attemptId"`;
interface MoneyRow {
  fundAmount: bigint;
  fxRateId: string;
  attemptId: string | null;
}

/**
 * Books payments of one batch and rail that arrived, all in one request.
 * `found` is how many there were, `left` those that the ledger refused together.
 */
const bookTogether = (
  { pool, ledger }: BookingDependencies,
  { batchId, rail }: { batchId: string; rail: Rail },
): Promise<{ found: number; left: string[] }> =>
  // Locked while we wait for the ledger, so that nobody acts on half an answer.
  withTransaction(pool, async (client) => {
    const { rows } = await client.query<MoneyRow & { id: string }>(
      `SELECT t.id, ${MONEY} FROM transfers t JOIN payout_batches b ON b.id = t.batch_id
        WHERE t.id IN (SELECT id FROM transfers
                        WHERE batch_id = $1 AND rail = $2 AND status = 'confirmed' AND ${DUE}
                        ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED)`,
      [batchId, rail, TOGETHER],
    );
    const ids = rows.map(({ id }) => id);
    const transfers = await transfersById(client, ids);
    const [first] = transfers;
    const fxRateId = rows[0]?.fxRateId;
    if (first === undefined || fxRateId === undefined) return { found: 0, left: [] };
    const payments = rows.map(({ attemptId, fundAmount }) => {
      if (attemptId === null) throw new Error("a payment that ended has no attempt");
      return { attemptId, reserved: money(fundAmount, FUND_CURRENCY), amount: first.amount };
    });
    const { programmeId } = first;
    try {
      await ledger.settleMany({ programmeId, rail, fxRateId, payments });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { found: ids.length, left: ids };
    }
    await client.query(
      `UPDATE transfers SET booking_problem = NULL, book_after = NULL
        WHERE id = ANY ($1::uuid[]) AND (booking_problem IS NOT NULL OR book_after IS NOT NULL)`,
      [ids],
    );
    // Each keeps the reason it was confirmed with.
    for (const [reason, those] of Map.groupBy(transfers, (transfer) => transfer.reason)) {
      await moveTransfers(client, those, ["booked"], reason);
    }
    return { found: ids.length, left: [] };
  });

/** Books one payment. What the ledger has against it is returned the first time it says so. */
const book = (
  { pool, ledger }: BookingDependencies,
  id: string,
): Promise<{ rail: Rail; code: string } | undefined> =>
  // Locked while we wait for the ledger, so that nobody acts on half an answer.
  withTransaction(pool, async (client) => {
    const { rows } = await client.query<MoneyRow>(
      `SELECT ${MONEY} FROM transfers t JOIN payout_batches b ON b.id = t.batch_id
        WHERE t.id = (SELECT id FROM transfers WHERE id = $1 AND ${TO_BOOK}
                         FOR UPDATE SKIP LOCKED)`,
      [id],
    );
    const [row] = rows;
    // Another copy of this service has it.
    if (row === undefined) return undefined;
    const [transfer] = await transfersById(client, [id]);
    if (transfer === undefined || row.attemptId === null) {
      throw new Error("a payment that ended has no attempt");
    }
    const { attemptId, fxRateId } = row;
    const { programmeId, rail, amount, reason } = transfer;
    const reserved = money(row.fundAmount, FUND_CURRENCY);
    try {
      if (transfer.status === "confirmed") {
        await ledger.settle({ attemptId, programmeId, reserved, rail, amount, fxRateId });
      } else {
        await ledger.release({ attemptId, programmeId, amount: reserved });
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await client.query(
        `UPDATE transfers SET booking_problem = $2, book_after = now() + interval '1 minute'
          WHERE id = $1`,
        [id, error.code],
      );
      return transfer.bookingProblem === error.code ? undefined : { rail, code: error.code };
    }
    await client.query(
      "UPDATE transfers SET booking_problem = NULL, book_after = NULL WHERE id = $1",
      [id],
    );
    await moveTransfer(
      client,
      transfer,
      transfer.status === "confirmed" ? "booked" : "reserve_released",
      reason,
    );
    return undefined;
  });

/** Nothing of it is on its way any more, or waits for a person or the ledger. */
const NOTHING_OPEN = `NOT EXISTS (SELECT FROM transfers t WHERE t.batch_id = b.id
  AND t.status NOT IN ('booked', 'reserve_released', 'held', 'cancelled'))`;

async function endBatches(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM payout_batches b WHERE status = 'dispatching' AND ${NOTHING_OPEN}`,
  );
  for (const { id } of rows) {
    await withTransaction(pool, async (client) => {
      const batch = await lockBatch(client, id);
      if (batch.status !== "dispatching") return;
      const { rowCount } = await client.query(
        "SELECT FROM transfers WHERE batch_id = $1 AND status = 'reserve_released' LIMIT 1",
        [id],
      );
      await move(client, batch, rowCount === 0 ? "completed" : "partially_failed", SELF);
    });
  }
}
