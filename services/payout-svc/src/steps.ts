// What a batch goes through by itself: its payees are read from the registry,
// risk-svc screens them, it is priced, and once approved the ledger reserves
// its money. Every step can be cut off anywhere and taken again.
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import {
  allocate,
  compare,
  convert,
  equals,
  multiply,
  toMinorString,
  type FxRate,
  type Money,
} from "@uplifta/money";
import { PRODUCER, batchById, cancelLocked, lockBatch, move, type Actor } from "./batches.ts";
import { Refusal } from "./http.ts";
import type { Ledger, Registry, Risk } from "./peers.ts";

const SELF: Actor = { type: "service", id: PRODUCER };
const SCREEN_AT_ONCE = 1000;
/** Rows set by one statement: 100,000 in one took longer than a statement may. */
const PRICE_AT_ONCE = 5000;

export interface StepDependencies {
  pool: Pool;
  registry: Registry;
  ledger: Pick<Ledger, "reserve">;
  risk: Risk;
  logger: Logger;
  /** A batch that takes more than this from the fund needs two approvers (§5.4). */
  secondApproverAbove: Money;
  /** How many payments are priced by one statement. */
  priceAtOnce?: number;
}

/** Takes every batch as far as it can go by itself now. One that fails does not stop the others. */
export async function advanceAll(dependencies: StepDependencies): Promise<void> {
  const { rows } = await dependencies.pool.query<{ id: string }>(
    `SELECT id FROM payout_batches
      WHERE status = 'draft' OR (status = 'approved' AND funding_problem IS NULL)
      ORDER BY created_at`,
  );
  for (const { id } of rows) {
    try {
      await advance(dependencies, id);
    } catch (error) {
      dependencies.logger.warn(
        { err: error, batch_id: id },
        "a payout batch must wait; will retry",
      );
    }
  }
}

export async function advance(dependencies: StepDependencies, id: string): Promise<void> {
  const batch = await batchById(dependencies.pool, id);
  if (batch.status === "draft") {
    while (await collectPage(dependencies, id));
    while (await screenPage(dependencies, id));
    await price(dependencies, id);
  } else if (batch.status === "approved" && batch.fundingProblem === null) {
    await fund(dependencies, id);
  }
}

/** Copies one page of payees. False when there are no more. */
async function collectPage({ pool, registry }: StepDependencies, id: string): Promise<boolean> {
  const { status, collected, collectAfter, cycleId } = await batchById(pool, id);
  if (status !== "draft" || collected) return false;
  const { payees, next } = await registry.payees(cycleId, collectAfter);
  return withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    if (batch.status !== "draft" || batch.collected) return false;
    // Another copy of this service was faster with this page.
    if (batch.collectAfter !== collectAfter) return true;
    const { rowCount } = await client.query(
      `INSERT INTO transfers (id, batch_id, cycle_id, beneficiary_id, instrument_id, rail,
                              number_token, bank_code, language, number_changed_at)
       SELECT t.id, $1, $2, t.beneficiary_id, t.instrument_id, t.rail, t.number_token,
              t.bank_code, t.language, t.number_changed_at
         FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::text[],
                     $9::text[], $10::timestamptz[])
           AS t (id, beneficiary_id, instrument_id, rail, number_token, bank_code, language,
                 number_changed_at)
       ON CONFLICT (beneficiary_id, cycle_id) WHERE status NOT IN ('held', 'cancelled')
       DO NOTHING`,
      [
        id,
        cycleId,
        payees.map(() => uuidV7()),
        payees.map((payee) => payee.beneficiaryId),
        payees.map((payee) => payee.instrumentId),
        payees.map((payee) => payee.rail),
        payees.map((payee) => payee.numberToken),
        payees.map((payee) => payee.bankCode),
        payees.map((payee) => payee.language),
        payees.map((payee) => payee.numberChangedAt),
      ],
    );
    await client.query(
      `UPDATE payout_batches
          SET skipped = skipped + $2, collect_after = coalesce($3, collect_after),
              collected_at = CASE WHEN $3::uuid IS NULL THEN now() END
        WHERE id = $1`,
      [id, payees.length - (rowCount ?? 0), next],
    );
    return next !== null;
  });
}

/** Has risk-svc look at some of the payees. Without its answer nobody goes on (§5.7). */
async function screenPage({ pool, risk }: StepDependencies, id: string): Promise<boolean> {
  const batch = await batchById(pool, id);
  if (batch.status !== "draft") return false;
  const { rows } = await pool.query<{
    transferId: string;
    beneficiaryId: string;
    numberChangedAt: Date | null;
  }>(
    `SELECT id AS "transferId", beneficiary_id AS "beneficiaryId",
            number_changed_at AS "numberChangedAt"
       FROM transfers WHERE batch_id = $1 AND screened_at IS NULL ORDER BY id LIMIT $2`,
    [id, SCREEN_AT_ONCE],
  );
  const [first] = rows;
  if (first === undefined) return false;
  const held = await risk.screen({
    // The same payees make the same question, so asking again gives the same answer.
    screeningId: first.transferId,
    batchId: id,
    programmeId: batch.programmeId,
    amount: batch.amount,
    payees: rows,
  });
  const asked = new Set(rows.map(({ transferId }) => transferId));
  if (held.some(({ transferId }) => !asked.has(transferId))) {
    throw new Error("risk-svc answered about somebody else");
  }
  return withTransaction(pool, async (client) => {
    if ((await lockBatch(client, id)).status !== "draft") return false;
    await client.query(
      `UPDATE transfers SET screened_at = now()
        WHERE id = ANY ($1::uuid[]) AND screened_at IS NULL`,
      [[...asked]],
    );
    for (const { transferId, rules } of held) {
      await client.query("UPDATE transfers SET status = 'held', held_for = $2 WHERE id = $1", [
        transferId,
        rules,
      ]);
    }
    return true;
  });
}

/**
 * What a batch costs. The whole is converted once, and shared out so that the
 * parts add up to it. Each part is then within a cent of its own value, as the
 * ledger demands when the transfer is paid (§5.1).
 */
export function costOf(amount: Money, payable: number, rate: FxRate) {
  const total = multiply(amount, BigInt(payable));
  const fundTotal = convert(total, rate).converted;
  const equal = Array.from({ length: payable }, () => 1n);
  return { total, fundTotal, shares: allocate(fundTotal, equal) };
}

/** Adds the batch up, and sets how many must approve it. */
export async function price(
  { pool, secondApproverAbove, priceAtOnce = PRICE_AT_ONCE }: StepDependencies,
  id: string,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    if (batch.status !== "draft" || !batch.collected) return;
    const { rows } = await client.query<{ payable: number; held: number; waiting: number }>(
      `SELECT (count(*) FILTER (WHERE status = 'pending'))::integer AS payable,
              (count(*) FILTER (WHERE status = 'held'))::integer AS held,
              (count(*) FILTER (WHERE screened_at IS NULL))::integer AS waiting
         FROM transfers WHERE batch_id = $1`,
      [id],
    );
    const { payable = 0, held = 0, waiting = 0 } = rows[0] ?? {};
    // Nobody is paid whom risk-svc has not looked at.
    if (waiting > 0) return;
    if (payable === 0) {
      await client.query("UPDATE payout_batches SET payable = 0, held = $2 WHERE id = $1", [
        id,
        held,
      ]);
      await cancelLocked(client, await batchById(client, id), "There is nobody to pay.", SELF);
      return;
    }
    const { total, fundTotal, shares } = costOf(batch.amount, payable, batch.rate);
    const [first] = shares;
    const last = shares.at(-1);
    if (first === undefined || last === undefined) throw new Error("no shares");
    // The first ones by id take the larger share. In parts, all in this one transaction.
    const larger = shares.filter((share) => equals(share, first)).length;
    const { rows: ids } = await client.query<{ id: string }>(
      "SELECT id FROM transfers WHERE batch_id = $1 AND status = 'pending' ORDER BY id",
      [id],
    );
    if (ids.length !== payable) throw new Error("a batch's payments changed while it was priced");
    for (let from = 0; from < ids.length; from += priceAtOnce) {
      const part = ids.slice(from, from + priceAtOnce);
      const { rowCount } = await client.query(
        `UPDATE transfers t SET fund_amount = p.amount
           FROM unnest($2::uuid[], $3::bigint[]) AS p (id, amount)
          WHERE t.id = p.id AND t.batch_id = $1 AND t.status = 'pending'`,
        [
          id,
          part.map((row) => row.id),
          part.map((_, n) => toMinorString(from + n < larger ? first : last)),
        ],
      );
      if (rowCount !== part.length)
        throw new Error("a batch's payments changed while it was priced");
    }
    await move(client, batch, "risk_screened", SELF, {
      set: ["payable = $4", "held = $5", "total = $6", "fund_total = $7", "approvals_needed = $8"],
      values: [
        payable,
        held,
        toMinorString(total),
        toMinorString(fundTotal),
        compare(fundTotal, secondApproverAbove) > 0 ? 2 : 1,
      ],
    });
  });
}

/**
 * Has the ledger set the batch's money aside. That we asked is written down
 * first: until the answer is clear, the batch cannot be cancelled, and the
 * same question is asked again. The batch's id makes that harmless.
 */
async function fund({ pool, ledger }: StepDependencies, id: string): Promise<void> {
  await pool.query(
    `UPDATE payout_batches SET funding_asked_at = now()
      WHERE id = $1 AND status = 'approved' AND funding_problem IS NULL
        AND funding_asked_at IS NULL`,
    [id],
  );
  // Locked while we wait for the ledger, so that nobody acts on half an answer.
  await withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    const { status, fundingAsked, programmeId, fundTotal } = batch;
    if (status !== "approved" || !fundingAsked || fundTotal === null) return;
    try {
      await ledger.reserve({ id, programmeId, amount: fundTotal });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      await client.query(
        "UPDATE payout_batches SET funding_asked_at = NULL, funding_problem = $2 WHERE id = $1",
        [id, error.code],
      );
      const snapshot = { id, status, version: batch.version, fund_total: fundTotal };
      await recordAudit(client, {
        producer: PRODUCER,
        actor: SELF,
        action: "payout_batch.funding_refused",
        target: { type: "payout_batch", id },
        targetVersion: batch.version,
        before: snapshot,
        after: { ...snapshot, funding_problem: error.code },
        reason: error.code,
      });
      return;
    }
    await move(client, batch, "funded", SELF);
  });
}
