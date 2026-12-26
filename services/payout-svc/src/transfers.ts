// The saga of one payment (spec §8.2): where it stands, and what news from a
// rail does to it. Everything that changes one locks its row first.
import { randomUUID } from "node:crypto";
import { prepareAudit } from "@uplifta/audit-client";
import {
  PayoutTransferChangedV3,
  createEvent,
  uuidV7,
  type EventOf,
  type PayoutCountry,
  type Rail,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient, type Queryable } from "@uplifta/db";
import { eventTraceId, type Logger } from "@uplifta/logger";
import { equals, money, toMinorString, type CurrencyCode, type Money } from "@uplifta/money";
import { enqueueAll, prepare, type OutboxRow } from "@uplifta/outbox";
import type { Failed, Paid, Pending } from "@uplifta/rails";
import { PRODUCER, type Actor } from "./batches.ts";

const SELF: Actor = { type: "service", id: PRODUCER };

export type TransferStatus =
  | "pending"
  | "held"
  | "cancelled"
  | "funds_reserved"
  | "risk_cleared"
  | "submitted"
  | "accepted_by_rail"
  | "unknown"
  | "confirmed"
  | "failed"
  | "manual_review"
  | "booked"
  | "reserve_released";
export type AttemptStatus =
  "queued" | "submitted" | "accepted_by_rail" | "unknown" | "confirmed" | "failed";

export interface Transfer {
  id: string;
  batchId: string;
  cycleId: string;
  programmeId: string;
  country: PayoutCountry;
  beneficiaryId: string;
  instrumentId: string;
  rail: Rail;
  numberToken: string;
  bankCode: string | null;
  amount: Money;
  status: TransferStatus;
  version: number;
  reason: string | null;
  /** Why the ledger would not book its end. */
  bookingProblem: string | null;
}
export interface Attempt {
  id: string;
  transferId: string;
  number: number;
  rail: Rail;
  reference: string;
  status: AttemptStatus;
  submittedAt: Date | null;
  /** Who we were to the rail when we sent it. Only they can ask about it. */
  account: string | null;
  railId: string | null;
  failureCode: string | null;
  /** When to ask the rail about it; null if there is no need. */
  askAt: Date | null;
  /** How often it was asked. */
  asks: number;
  /** How often sending it, and asking about it, were put off. */
  tries: number;
  askTries: number;
}

type Row = Omit<Transfer, "amount"> & {
  amount: bigint;
  currency: CurrencyCode;
};
const TRANSFER = `t.id, t.batch_id AS "batchId", t.cycle_id AS "cycleId",
    b.programme_id AS "programmeId", b.country, t.beneficiary_id AS "beneficiaryId",
    t.instrument_id AS "instrumentId", t.rail, t.number_token AS "numberToken",
    t.bank_code AS "bankCode", b.amount, b.currency, t.status, t.version, t.reason,
    t.booking_problem AS "bookingProblem"`;
const toTransfer = ({ amount, currency, ...rest }: Row): Transfer => ({
  ...rest,
  amount: money(amount, currency),
});

export async function transfersById(db: Queryable, ids: readonly string[]): Promise<Transfer[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${TRANSFER} FROM transfers t JOIN payout_batches b ON b.id = t.batch_id
      WHERE t.id = ANY ($1::uuid[])`,
    [ids],
  );
  return rows.map(toTransfer);
}

type AttemptRow = Row & {
  attemptId: string;
  number: number;
  reference: string;
  attemptStatus: AttemptStatus;
  submittedAt: Date | null;
  account: string | null;
  railId: string | null;
  failureCode: string | null;
  askAt: Date | null;
  asks: number;
  tries: number;
  askTries: number;
};
export interface Pair {
  transfer: Transfer;
  attempt: Attempt;
}
async function readAttempt(
  db: Queryable,
  by: { id: string } | { rail: string; reference: string },
  lock: string,
): Promise<Pair | undefined> {
  const [where, values] =
    "id" in by
      ? ["a.id = $1", [by.id]]
      : ["a.rail = $1 AND a.reference = $2", [by.rail, by.reference]];
  const { rows } = await db.query<AttemptRow>(
    `SELECT ${TRANSFER}, a.id AS "attemptId", a.number, a.reference, a.status AS "attemptStatus",
            a.submitted_at AS "submittedAt", a.account, a.rail_id AS "railId",
            a.failure_code AS "failureCode", a.ask_at AS "askAt", a.asks,
            a.tries, a.ask_tries AS "askTries"
       FROM transfer_attempts a JOIN transfers t ON t.id = a.transfer_id
       JOIN payout_batches b ON b.id = t.batch_id
      WHERE ${where} ${lock}`,
    values,
  );
  if (rows[0] === undefined) return undefined;
  const { attemptId, number, reference, attemptStatus, submittedAt, railId, ...more } = rows[0];
  const { failureCode, askAt, asks, tries, askTries, account, ...row } = more;
  return {
    transfer: toTransfer(row),
    attempt: {
      id: attemptId,
      transferId: row.id,
      number,
      rail: row.rail,
      reference,
      status: attemptStatus,
      submittedAt,
      account,
      railId,
      failureCode,
      askAt,
      asks,
      tries,
      askTries,
    },
  };
}

export const attemptById = (db: Queryable, id: string) => readAttempt(db, { id }, "");
/** Both rows, locked, as they are once nobody else has them. */
export const lockAttempt = (
  client: PoolClient,
  by: { id: string } | { rail: string; reference: string },
) => readAttempt(client, by, "FOR UPDATE OF t, a");

const audited = ({ id, batchId, rail, amount, status, version, reason }: Transfer) => ({
  id,
  batch_id: batchId,
  rail,
  amount,
  status,
  version,
  reason,
});

/** A payment's attempts, as a rail's statement names them (§8.5). */
type Told = EventOf<typeof PayoutTransferChangedV3>["payload"]["attempts"];
async function attemptsOf(db: Queryable, transfers: readonly string[]): Promise<Map<string, Told>> {
  const { rows } = await db.query<{
    transfer_id: string;
    attempt_id: string;
    number: number;
    reference: string;
    status: AttemptStatus;
    rail_id: string | null;
  }>(
    `SELECT transfer_id, id AS attempt_id, number, reference, status, rail_id
       FROM transfer_attempts WHERE transfer_id = ANY ($1::uuid[]) ORDER BY transfer_id, number`,
    [transfers],
  );
  const found = new Map<string, Told>();
  for (const { transfer_id: transfer, ...attempt } of rows) {
    found.set(transfer, [...(found.get(transfer) ?? []), attempt]);
  }
  return found;
}

/** What the auditors and everybody else hear of one step. */
const tell = (before: Transfer, after: Transfer, attempts: Told): OutboxRow[] => [
  prepareAudit({
    producer: PRODUCER,
    actor: SELF,
    action: `payout_transfer.${after.status}`,
    target: { type: "payout_transfer", id: after.id },
    targetVersion: after.version,
    before: audited(before),
    after: audited(after),
    ...(after.reason === null ? {} : { reason: after.reason }),
  }),
  prepare(
    PayoutTransferChangedV3,
    createEvent(PayoutTransferChangedV3, {
      producer: PRODUCER,
      trace_id: eventTraceId(),
      aggregate_id: after.id,
      aggregate_version: after.version,
      payload: {
        transfer_id: after.id,
        batch_id: after.batchId,
        programme_id: after.programmeId,
        cycle_id: after.cycleId,
        beneficiary_id: after.beneficiaryId,
        country: after.country,
        rail: after.rail,
        amount: after.amount,
        status: after.status,
        reason: after.reason,
        attempts,
      },
    }),
  ),
];

/**
 * Takes locked transfers, all in the same state, through one or more steps.
 * As few queries as possible: every payment comes through here five times.
 */
export async function moveTransfers(
  client: PoolClient,
  transfers: readonly Transfer[],
  steps: readonly TransferStatus[],
  reason: string | null = null,
): Promise<void> {
  const news: OutboxRow[] = [];
  // After the attempts' own changes in this transaction, which nothing below makes.
  const attempts = await attemptsOf(
    client,
    transfers.map(({ id }) => id),
  );
  let before = transfers;
  for (const to of steps) {
    const { rowCount } = await client.query(
      `UPDATE transfers SET status = $3, reason = $4, version = version + 1
        WHERE id = ANY ($1::uuid[]) AND status = $2`,
      [before.map(({ id }) => id), before[0]?.status, to, reason],
    );
    if (rowCount !== before.length) throw new Error(`transfers are no longer where they were`);
    const after = before.map((transfer) => ({
      ...transfer,
      status: to,
      reason,
      version: transfer.version + 1,
    }));
    for (const [n, transfer] of after.entries())
      news.push(...tell(before[n] ?? transfer, transfer, attempts.get(transfer.id) ?? []));
    before = after;
  }
  await enqueueAll(client, news);
}
export const moveTransfer = (
  client: PoolClient,
  transfer: Transfer,
  to: TransferStatus,
  reason: string | null = null,
): Promise<void> => moveTransfers(client, [transfer], [to], reason);

/** How often one payment is tried. After that a person has to look. */
export const MAX_ATTEMPTS = 3;
/** These pass by themselves: the float is filled up, the limit is a new day's. */
const PASSING = new Set([
  "insufficient_float",
  "limit_reached",
  "expired",
  "not_received",
  // Not why, as in Airtel's callbacks. Asked again, it may say.
  "refused",
]);

/**
 * Certain that it failed, or certain that it never left. What may work later
 * stays `failed` until the rail has said so once more; then a new attempt is
 * made (`tryAgain`). Everything else needs a person: nobody is left unpaid
 * without somebody knowing.
 */
export async function failAttempt(
  client: PoolClient,
  { transfer, attempt }: Pair,
  code: string,
): Promise<void> {
  const later = PASSING.has(code) && attempt.submittedAt !== null && attempt.number < MAX_ATTEMPTS;
  // Once a person has it, it stays with them.
  const theirs = transfer.status === "manual_review";
  await client.query(
    `UPDATE transfer_attempts SET status = 'failed', failure_code = $2, ended_at = now(),
            ask_at = CASE WHEN $3 THEN now() + number * interval '2 minutes' END
      WHERE id = $1`,
    [attempt.id, code, later && !theirs],
  );
  if (theirs) return;
  await moveTransfers(client, [transfer], later ? ["failed"] : ["failed", "manual_review"], code);
}

/** A new attempt, with a reference of its own. The dispatcher sends it. */
export async function addAttempt(client: PoolClient, transfer: Transfer): Promise<void> {
  await client.query(
    `INSERT INTO transfer_attempts (id, transfer_id, number, rail, reference)
     SELECT $1, $2, max(number) + 1, $3, $4 FROM transfer_attempts WHERE transfer_id = $2`,
    [uuidV7(), transfer.id, transfer.rail, randomUUID()],
  );
}

/**
 * The rail said no, and said it again when we asked. Only then a new attempt
 * is made (§8.3), unless it now names a reason that will not pass.
 */
async function tryAgain(
  client: PoolClient,
  logger: Logger,
  { transfer, attempt }: Pair,
  code: string,
): Promise<void> {
  if (!PASSING.has(code)) {
    await client.query("UPDATE transfer_attempts SET failure_code = $2 WHERE id = $1", [
      attempt.id,
      code,
    ]);
    await toReview(client, logger, transfer, code);
    return;
  }
  await client.query("UPDATE transfer_attempts SET ask_at = NULL WHERE id = $1", [attempt.id]);
  await addAttempt(client, transfer);
  await moveTransfer(client, transfer, "funds_reserved", "trying_again");
}

const advance = async (client: PoolClient, attempt: Attempt, to: "accepted_by_rail" | "unknown") =>
  client.query(
    `UPDATE transfer_attempts SET status = $2, submitted_at = coalesce(submitted_at, now()),
            ask_at = CASE WHEN $2 = 'unknown' THEN now() END
      WHERE id = $1`,
    [attempt.id, to],
  );

/** No answer came, or none that makes sense, or the callback is overdue. */
export async function setUnknown(client: PoolClient, { transfer, attempt }: Pair): Promise<void> {
  // A callback may have been faster.
  if (attempt.status !== "submitted" && attempt.status !== "accepted_by_rail") return;
  await advance(client, attempt, "unknown");
  if (transfer.status !== "manual_review") await moveTransfer(client, transfer, "unknown");
}

const ENDED = new Set<TransferStatus>(["confirmed", "booked", "reserve_released"]);

/** Hands it to a person, and keeps whatever has not left yet from leaving. */
export async function toReview(
  client: PoolClient,
  logger: Logger,
  transfer: Transfer,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE transfer_attempts SET status = 'failed', failure_code = 'superseded', ended_at = now()
      WHERE transfer_id = $1 AND status = 'queued'`,
    [transfer.id],
  );
  await client.query("UPDATE transfer_attempts SET ask_at = NULL WHERE transfer_id = $1", [
    transfer.id,
  ]);
  if (transfer.status === "manual_review") return;
  if (ENDED.has(transfer.status)) {
    // That is final: reconciliation opens a case (ADR-0005).
    logger.error(
      { transfer_id: transfer.id, status: transfer.status, reason },
      "a rail paid for a payment that had ended",
    );
    return;
  }
  await moveTransfer(client, transfer, "manual_review", reason);
}

/**
 * What a rail says about an attempt, in its answer or a callback. News comes
 * twice, late and in any order. What is certain stands: `pending` never undoes
 * it, and money that arrives against expectation goes to a person (ADR-0005).
 * False: we know of no such attempt.
 */
export const hearFromRail = (
  pool: Pool,
  logger: Logger,
  by: { rail: string; reference: string },
  news: Paid | Failed | Pending,
): Promise<boolean> =>
  withTransaction(pool, async (client) => {
    const locked = await lockAttempt(client, by);
    if (locked === undefined) return false;
    const { transfer, attempt } = locked;
    const about = { transfer_id: transfer.id, attempt_id: attempt.id };

    if (news.state === "paid") {
      // As its statement would have it, whatever we make of it (D39).
      const amount = news.amount ?? transfer.amount;
      await client.query(
        `INSERT INTO rail_reports (rail, rail_id, reference, amount, currency)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [attempt.rail, news.railId, by.reference, toMinorString(amount), amount.currency],
      );
    }
    if (attempt.status === "confirmed") {
      if (news.state === "failed" || (news.state === "paid" && news.railId !== attempt.railId)) {
        logger.error({ ...about, state: news.state }, "a rail contradicts a confirmed payment");
      }
      return true;
    }
    if (news.state === "pending") {
      if (!["failed", "accepted_by_rail"].includes(attempt.status)) {
        await advance(client, attempt, "accepted_by_rail");
        if (transfer.status !== "manual_review") {
          await moveTransfer(client, transfer, "accepted_by_rail");
        }
      }
      return true;
    }
    if (news.state === "failed") {
      if (attempt.status !== "failed") await failAttempt(client, locked, news.code);
      else if (attempt.askAt !== null && attempt.asks > 0 && transfer.status === "failed") {
        await tryAgain(client, logger, locked, news.code);
      }
      return true;
    }

    const { rows } = await client.query(
      "SELECT FROM transfer_attempts WHERE rail = $1 AND rail_id = $2 AND id <> $3",
      [attempt.rail, news.railId, attempt.id],
    );
    if (rows.length > 0) {
      // It says this payment is one that already belongs to somebody else.
      logger.error(about, "a rail gave one payment's id to two attempts");
      // Whether this one was paid, nobody knows.
      if (attempt.status !== "failed") await advance(client, attempt, "unknown");
      await toReview(client, logger, transfer, "rail_id_reused");
      return true;
    }
    if (attempt.status === "failed") {
      await client.query("UPDATE transfer_attempts SET rail_id = $2 WHERE id = $1", [
        attempt.id,
        news.railId,
      ]);
      logger.error(about, "a rail paid after it had said that it failed");
      // Also if a new attempt is under way by now.
      await toReview(client, logger, transfer, "paid_after_failure");
      return true;
    }
    await client.query(
      `UPDATE transfer_attempts SET status = 'confirmed', rail_id = $2, ended_at = now(), ask_at = NULL
        WHERE id = $1`,
      [attempt.id, news.railId],
    );
    if (transfer.status === "manual_review") return true;
    if (news.amount !== undefined && !equals(news.amount, transfer.amount)) {
      logger.error(about, "a rail paid another amount than it was asked to");
      await moveTransfer(client, transfer, "manual_review", "amount_mismatch");
      return true;
    }
    await moveTransfer(client, transfer, "confirmed");
    return true;
  });
