// Payout batches (spec §8.1): made from a programme cycle, read, approved and
// cancelled by people. What happens by itself in between is in steps.ts.
import { recordAudit, type AuditEntry } from "@uplifta/audit-client";
import { PayoutBatchChangedV1, createEvent, type PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import {
  convert,
  fxRate,
  isZero,
  money,
  toMinorString,
  type CurrencyCode,
  type FxRate,
  type Money,
} from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import type { Cycle, Ledger } from "./peers.ts";

export const PRODUCER = "payout-svc";
/** Programme funds are held in US dollars (§2.1). */
export const FUND_CURRENCY = "USD";
export type Actor = AuditEntry["actor"];

export const STATUSES = [
  "draft",
  "risk_screened",
  "approved",
  "funded",
  "dispatching",
  "completed",
  "partially_failed",
  "cancelled",
] as const;
export type Status = (typeof STATUSES)[number];

export interface Batch {
  id: string;
  cycleId: string;
  programmeId: string;
  country: PayoutCountry;
  amount: Money;
  payOn: string;
  status: Status;
  version: number;
  createdBy: string;
  createdAt: Date;
  /** From the payout currency to the fund's. */
  rate: FxRate;
  collectAfter: string | null;
  collected: boolean;
  skipped: number;
  payable: number | null;
  held: number | null;
  total: Money | null;
  fundTotal: Money | null;
  approvalsNeeded: number | null;
  approvals: { approverId: string; approvedAt: Date }[];
  fundingAsked: boolean;
  fundingProblem: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
}

interface Row {
  id: string;
  cycle_id: string;
  programme_id: string;
  country: PayoutCountry;
  amount: bigint;
  currency: CurrencyCode;
  pay_on: string;
  status: Status;
  version: number;
  created_by: string;
  created_at: Date;
  fx_rate_id: string;
  fx_numerator: bigint;
  fx_denominator: bigint;
  collect_after: string | null;
  collected_at: Date | null;
  skipped: number;
  payable: number | null;
  held: number | null;
  total: bigint | null;
  fund_total: bigint | null;
  approvals_needed: number | null;
  approvals: { approver_id: string; approved_at: string }[];
  funding_asked_at: Date | null;
  funding_problem: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
}
const COLUMNS = `b.*, b.pay_on::text AS pay_on,
  (SELECT coalesce(json_agg(json_build_object(
            'approver_id', a.approver_id, 'approved_at', a.approved_at)
            ORDER BY a.approved_at, a.approver_id), '[]')
     FROM batch_approvals a WHERE a.batch_id = b.id) AS approvals`;

const toBatch = (row: Row): Batch => ({
  id: row.id,
  cycleId: row.cycle_id,
  programmeId: row.programme_id,
  country: row.country,
  amount: money(row.amount, row.currency),
  payOn: row.pay_on,
  status: row.status,
  version: row.version,
  createdBy: row.created_by,
  createdAt: row.created_at,
  rate: fxRate({
    id: row.fx_rate_id,
    from: row.currency,
    to: FUND_CURRENCY,
    numerator: row.fx_numerator,
    denominator: row.fx_denominator,
  }),
  collectAfter: row.collect_after,
  collected: row.collected_at !== null,
  skipped: row.skipped,
  payable: row.payable,
  held: row.held,
  total: row.total === null ? null : money(row.total, row.currency),
  fundTotal: row.fund_total === null ? null : money(row.fund_total, FUND_CURRENCY),
  approvalsNeeded: row.approvals_needed,
  approvals: row.approvals.map((approval) => ({
    approverId: approval.approver_id,
    approvedAt: new Date(approval.approved_at),
  })),
  fundingAsked: row.funding_asked_at !== null,
  fundingProblem: row.funding_problem,
  cancelledBy: row.cancelled_by,
  cancelReason: row.cancel_reason,
});

export async function batchById(db: Queryable, id: string): Promise<Batch> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM payout_batches b WHERE b.id = $1`, [
    id,
  ]);
  if (rows[0] === undefined) throw new HttpProblem(404, "batch_not_found");
  return toBatch(rows[0]);
}

/** Everybody who changes a batch locks it first, and then looks at it. */
export async function lockBatch(client: PoolClient, id: string): Promise<Batch> {
  await client.query("SELECT FROM payout_batches WHERE id = $1 FOR UPDATE", [id]);
  return batchById(client, id);
}

export interface Filter {
  /** Null: all of them. */
  countries: readonly string[] | null;
  programmes: readonly string[] | null;
  status: Status | null;
  limit: number;
}
/** The latest first. */
export async function batches(db: Queryable, filter: Filter): Promise<Batch[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM payout_batches b
      WHERE ($1::text[] IS NULL OR b.country = ANY ($1))
        AND ($2::text[] IS NULL OR b.programme_id::text = ANY ($2))
        AND ($3::text IS NULL OR b.status = $3)
      ORDER BY b.created_at DESC, b.id DESC LIMIT $4`,
    [filter.countries, filter.programmes, filter.status, filter.limit],
  );
  return rows.map(toBatch);
}

export interface ListedTransfer {
  id: string;
  beneficiaryId: string;
  rail: string;
  status: string;
  heldFor: string[] | null;
  reason: string | null;
}
export async function transfers(
  db: Queryable,
  batchId: string,
  after: string | null,
  limit: number,
): Promise<ListedTransfer[]> {
  const { rows } = await db.query<ListedTransfer>(
    `SELECT id, beneficiary_id AS "beneficiaryId", rail, status, held_for AS "heldFor", reason
       FROM transfers WHERE batch_id = $1 AND ($2::uuid IS NULL OR id > $2)
      ORDER BY id LIMIT $3`,
    [batchId, after, limit],
  );
  return rows;
}

/** How many of a batch's payments are where. Statuses nobody has are left out. */
export async function progressOf(db: Queryable, batchId: string): Promise<Record<string, number>> {
  const { rows } = await db.query<{ status: string; count: number }>(
    `SELECT status, count(*)::integer AS count FROM transfers WHERE batch_id = $1 GROUP BY status`,
    [batchId],
  );
  return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
}

/** What the audit trail keeps the hash of. */
export const audited = (batch: Batch) => ({
  id: batch.id,
  cycle_id: batch.cycleId,
  programme_id: batch.programmeId,
  status: batch.status,
  version: batch.version,
  amount: batch.amount,
  fx_rate_id: batch.rate.id,
  payable: batch.payable,
  held: batch.held,
  total: batch.total,
  fund_total: batch.fundTotal,
  approvals: batch.approvals.map(({ approverId }) => approverId),
});

/** Records that a batch was made or has moved on: for the auditors, and as an event. */
export async function announce(
  client: PoolClient,
  before: Batch | null,
  after: Batch,
  actor: Actor,
  reason?: string,
): Promise<void> {
  await recordAudit(client, {
    producer: PRODUCER,
    actor,
    action: `payout_batch.${before === null ? "created" : after.status}`,
    target: { type: "payout_batch", id: after.id },
    targetVersion: after.version,
    before: before === null ? null : audited(before),
    after: audited(after),
    ...(reason === undefined ? {} : { reason }),
  });
  await enqueue(
    client,
    PayoutBatchChangedV1,
    createEvent(PayoutBatchChangedV1, {
      producer: PRODUCER,
      trace_id: eventTraceId(),
      aggregate_id: after.id,
      aggregate_version: after.version,
      payload: {
        batch_id: after.id,
        programme_id: after.programmeId,
        cycle_id: after.cycleId,
        country: after.country,
        status: after.status,
        payable: after.payable,
        held: after.held,
        total: after.total,
        fund_total: after.fundTotal,
      },
    }),
  );
}

/**
 * Moves a locked batch on. `set` gives the other columns that change with the
 * status, and `values` what is in them, from $4 on.
 */
export async function move(
  client: PoolClient,
  batch: Batch,
  to: Status,
  actor: Actor,
  { set = [], values = [], reason }: { set?: string[]; values?: unknown[]; reason?: string } = {},
): Promise<Batch> {
  const { rowCount } = await client.query(
    `UPDATE payout_batches
        SET ${["status = $3", "version = version + 1", ...set].join(", ")}
      WHERE id = $1 AND status = $2`,
    [batch.id, batch.status, to, ...values],
  );
  if (rowCount !== 1) throw new Error(`batch ${batch.id} is no longer ${batch.status}`);
  const after = await batchById(client, batch.id);
  await announce(client, batch, after, actor, reason);
  return after;
}

/** Safe to repeat with one id: `created` is false the second time. */
export async function createBatch(
  { pool, ledger }: { pool: Pool; ledger: Pick<Ledger, "latestRate"> },
  id: string,
  cycle: Cycle,
  maker: string,
): Promise<{ batch: Batch; created: boolean }> {
  const rate = await ledger.latestRate(cycle.amount.currency, FUND_CURRENCY);
  if (isZero(convert(cycle.amount, rate).converted)) {
    throw new HttpProblem(422, "amount_too_small", "Each payment must be worth at least a cent.");
  }
  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO payout_batches (id, cycle_id, programme_id, country, amount, currency, pay_on,
                                   created_by, fx_rate_id, fx_numerator, fx_denominator)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO NOTHING`,
      [
        id,
        cycle.id,
        cycle.programmeId,
        cycle.country,
        toMinorString(cycle.amount),
        cycle.amount.currency,
        cycle.payOn,
        maker,
        rate.id,
        rate.numerator.toString(),
        rate.denominator.toString(),
      ],
    );
    const batch = await batchById(client, id);
    if (rowCount === 0) {
      if (batch.cycleId !== cycle.id || batch.createdBy !== maker) {
        throw new HttpProblem(409, "batch_conflict", "This id is another batch's.");
      }
      return { batch, created: false };
    }
    await announce(client, null, batch, { type: "user", id: maker });
    return { batch, created: true };
  });
}

/**
 * One person says yes. The last yes that is needed approves the batch. Saying
 * it twice is the same as once. `version` is of the batch they looked at.
 */
export const approve = (
  pool: Pool,
  id: string,
  version: number,
  approver: string,
): Promise<Batch> =>
  withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    if (batch.createdBy === approver) {
      throw new HttpProblem(403, "own_batch", "Somebody else must approve a batch you made.");
    }
    if (batch.approvals.some(({ approverId }) => approverId === approver)) return batch;
    if (batch.status !== "risk_screened") {
      throw new HttpProblem(409, "not_waiting_for_approval", `The batch is ${batch.status}.`);
    }
    if (batch.version !== version) {
      throw new HttpProblem(409, "batch_changed", "Look at the batch again before you approve it.");
    }
    await client.query(
      "INSERT INTO batch_approvals (batch_id, approver_id, maker_id) VALUES ($1, $2, $3)",
      [id, approver, batch.createdBy],
    );
    const actor: Actor = { type: "user", id: approver };
    const said = await batchById(client, id);
    await recordAudit(client, {
      producer: PRODUCER,
      actor,
      action: "payout_batch.approval_given",
      target: { type: "payout_batch", id },
      targetVersion: said.version,
      before: audited(batch),
      after: audited(said),
    });
    const enough = said.approvals.length >= (said.approvalsNeeded ?? Infinity);
    return enough ? move(client, said, "approved", actor) : said;
  });

/**
 * Gives a batch up, so that its beneficiaries can be in another one. Not once
 * the ledger has been asked for the money: it may have said yes.
 */
export const cancel = (pool: Pool, id: string, reason: string, actor: Actor): Promise<Batch> =>
  withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    if (batch.status === "cancelled") return batch;
    if (!["draft", "risk_screened", "approved"].includes(batch.status) || batch.fundingAsked) {
      throw new HttpProblem(409, "too_late", "The batch has its money, or is getting it now.");
    }
    return cancelLocked(client, batch, reason, actor);
  });

export async function cancelLocked(
  client: PoolClient,
  batch: Batch,
  reason: string,
  actor: Actor,
): Promise<Batch> {
  await client.query(
    "UPDATE transfers SET status = 'cancelled' WHERE batch_id = $1 AND status = 'pending'",
    [batch.id],
  );
  return move(client, batch, "cancelled", actor, {
    set: ["cancelled_by = $4", "cancel_reason = $5"],
    values: [actor.id, reason],
    reason,
  });
}

/** After the ledger said no: somebody asks to try again, because gifts have come in. */
export const askForFundsAgain = (pool: Pool, id: string, actor: Actor): Promise<Batch> =>
  withTransaction(pool, async (client) => {
    const batch = await lockBatch(client, id);
    if (batch.status !== "approved") {
      throw new HttpProblem(409, "not_waiting_for_funds", `The batch is ${batch.status}.`);
    }
    if (batch.fundingProblem === null) return batch;
    await client.query("UPDATE payout_batches SET funding_problem = NULL WHERE id = $1", [id]);
    await recordAudit(client, {
      producer: PRODUCER,
      actor,
      action: "payout_batch.funding_asked_again",
      target: { type: "payout_batch", id },
      targetVersion: batch.version,
      before: audited(batch),
      after: audited(batch),
    });
    return batchById(client, id);
  });
