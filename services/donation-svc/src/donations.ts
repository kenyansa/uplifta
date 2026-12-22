// A gift's life (spec §6.2):
//   created → requires_action → processing → succeeded | failed | canceled,
//   then refunded or disputed.
//
// Nothing here believes a browser, and webhooks are only a reason to look,
// unless they know more than the gateway can be asked (M-Pesa). What happened
// is applied by `sync`, under a lock on the gift. So it does not matter which news
// comes first, twice, or not at all.
import { recordAudit } from "@uplifta/audit-client";
import {
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationPaymentDeclinedV1,
  DonationRefundFailedV1,
  DonationRefundedV1,
  DonationSucceededV3,
  createEvent,
  type giftRestriction,
  uuidV7,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient, type Queryable } from "@uplifta/db";
import { eventTraceId, type Logger } from "@uplifta/logger";
import {
  equals,
  isPositive,
  isZero,
  money,
  subtract,
  sum,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { HttpProblem, type Sealer } from "@uplifta/service";
import type { z } from "zod";
import {
  GatewayRefusal,
  GatewayUnclear,
  type GatewayDispute,
  type GatewayName,
  type GatewayRefund,
  type PaymentStatus,
  type PaymentGateway,
} from "./gateway.ts";
import { LedgerRefusal, LedgerUnclear, type CoverageSource, type Ledger } from "./ledger.ts";
import { monthlyGiftPaid, monthlyGiftUnpaid, startMonthlyGift } from "./monthly.ts";
import { decide } from "./refunds.ts";
import type { Risk } from "./risk.ts";
import { NOT_ACCEPTED, planScreening, screenGift, screenPayer } from "./screening.ts";

const PRODUCER = "donation-svc";

export type Restriction = z.output<typeof giftRestriction>;
export type DonationStatus =
  | "created"
  | "requires_action"
  | "processing"
  | "succeeded"
  | "failed"
  | "canceled"
  | "refund_pending"
  | "refunded"
  | "disputed";

export interface Actor {
  type: "user" | "service";
  id: string;
}
/** For what happens by itself, or because the gateway says so. */
export const ITSELF: Actor = { type: "service", id: PRODUCER };

export interface Donation {
  id: string;
  donorId: string;
  /** The donor's sign-in id; null for a guest. */
  donorSubject: string | null;
  amount: Money;
  schedule: "one_off" | "monthly";
  restriction: Restriction;
  gateway: GatewayName;
  status: DonationStatus;
  order: string | null;
  payment: string | null;
  receipt: string | null;
  failureCode: string | null;
  card: { brand: string; last4: string } | null;
  receiptNumber: string | null;
  monthlyGiftId: string | null;
  /** YYYY-MM-DD */
  period: string | null;
  requestHash: string | null;
  version: number;
  createdAt: Date;
  succeededAt: Date | null;
}

interface Row {
  id: string;
  donor_id: string;
  subject: string | null;
  amount: bigint;
  currency: CurrencyCode;
  schedule: Donation["schedule"];
  restriction: Restriction;
  gateway: GatewayName;
  status: DonationStatus;
  gateway_order: string | null;
  gateway_payment: string | null;
  gateway_receipt: string | null;
  failure_code: string | null;
  card_brand: string | null;
  card_last4: string | null;
  receipt_number: string | null;
  monthly_gift_id: string | null;
  period: string | null;
  request_hash: string | null;
  version: number;
  created_at: Date;
  succeeded_at: Date | null;
}

const COLUMNS = `d.id, d.donor_id, p.subject, d.amount, d.currency, d.schedule, d.restriction,
  d.gateway, d.status, d.gateway_order, d.gateway_payment, d.gateway_receipt, d.failure_code, d.card_brand,
  d.card_last4, d.receipt_number, d.monthly_gift_id, d.period::text AS period, d.request_hash,
  d.version, d.created_at, d.succeeded_at`;

const read = (row: Row): Donation => ({
  id: row.id,
  donorId: row.donor_id,
  donorSubject: row.subject,
  amount: money(row.amount, row.currency),
  schedule: row.schedule,
  restriction: row.restriction,
  gateway: row.gateway,
  status: row.status,
  order: row.gateway_order,
  payment: row.gateway_payment,
  receipt: row.gateway_receipt,
  failureCode: row.failure_code,
  card:
    row.card_brand === null || row.card_last4 === null
      ? null
      : { brand: row.card_brand, last4: row.card_last4 },
  receiptNumber: row.receipt_number,
  monthlyGiftId: row.monthly_gift_id,
  period: row.period,
  requestHash: row.request_hash,
  version: row.version,
  createdAt: row.created_at,
  succeededAt: row.succeeded_at,
});

export async function findDonation(
  db: Queryable,
  by: "id" | "request_key" | "gateway_payment",
  value: string,
  lock = false,
): Promise<Donation | undefined> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM donations d JOIN donors p ON p.id = d.donor_id
     WHERE d.${by} = $1 ${lock ? "FOR UPDATE OF d" : ""}`,
    [value],
  );
  return rows[0] && read(rows[0]);
}

/** Our id for whoever signed in as `subject`; null if they never gave. */
export async function donorIdOf(db: Queryable, subject: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM donors WHERE subject = $1", [
    subject,
  ]);
  return rows[0]?.id ?? null;
}

export async function donationsOf(db: Queryable, subject: string): Promise<Donation[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM donations d JOIN donors p ON p.id = d.donor_id
     WHERE p.subject = $1 ORDER BY d.created_at DESC, d.id DESC LIMIT 200`,
    [subject],
  );
  return rows.map(read);
}

async function locked(db: Queryable, id: string): Promise<Donation> {
  const donation = await findDonation(db, "id", id, true);
  if (donation === undefined) throw new Error(`donation ${id} is gone`);
  return donation;
}

/** What the audit trail hashes: the state, and nothing about the donor or card. */
const audited = (donation: Donation) => ({
  id: donation.id,
  donor_id: donation.donorId,
  status: donation.status,
  amount: donation.amount,
  schedule: donation.schedule,
  restriction: donation.restriction,
  gateway: donation.gateway,
  order: donation.order,
  payment: donation.payment,
  gateway_receipt: donation.receipt,
  receipt_number: donation.receiptNumber,
  version: donation.version,
});

async function audit(
  db: Queryable,
  action: string,
  before: Donation | null,
  after: Donation,
  actor: Actor,
  reason?: string,
): Promise<void> {
  await recordAudit(db, {
    producer: PRODUCER,
    actor: { type: actor.type, id: actor.id },
    action,
    target: { type: "donation", id: after.id },
    targetVersion: after.version,
    before: before && audited(before),
    after: audited(after),
    ...(reason === undefined ? {} : { reason }),
  });
}

interface Change {
  order?: string | undefined;
  payment?: string;
  receipt?: string | undefined;
  failureCode?: string;
  card?: { brand: string; last4: string } | undefined;
  /** Seconds until someone should look again; undefined: nothing is pending. */
  checkIn?: number | undefined;
  reason?: string;
  /** For the audit trail, when the new state does not say enough. */
  action?: string | undefined;
}

/**
 * Moves a gift on, if it still is as `from` says. Undefined: something else
 * moved it first, and nothing was changed.
 */
async function move(
  db: Queryable,
  from: Donation,
  to: DonationStatus,
  actor: Actor,
  change: Change = {},
): Promise<Donation | undefined> {
  const { rowCount } = await db.query(
    `UPDATE donations SET
       status = $3, version = version + 1, checks = 0,
       check_after = now() + make_interval(secs => $4),
       gateway_order = coalesce($5, gateway_order),
       gateway_payment = coalesce($6, gateway_payment),
       gateway_receipt = coalesce(gateway_receipt, $11),
       failure_code = $7,
       card_brand = coalesce($8, card_brand), card_last4 = coalesce($9, card_last4),
       succeeded_at = CASE WHEN $3 = 'succeeded' THEN coalesce(succeeded_at, now())
                           ELSE succeeded_at END,
       receipt_number = CASE WHEN $3 = 'succeeded' AND receipt_number IS NULL
         THEN 'UPL-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' ||
              lpad(n.n::text, greatest(6, length(n.n::text)), '0')
         ELSE receipt_number END
     FROM (SELECT CASE WHEN $3 = 'succeeded' THEN nextval('receipt_numbers') END AS n) AS n
     WHERE id = $1 AND status = $2 AND version = $10`,
    [
      from.id,
      from.status,
      to,
      change.checkIn ?? null,
      change.order ?? null,
      change.payment ?? null,
      change.failureCode ?? null,
      change.card?.brand ?? null,
      change.card?.last4 ?? null,
      from.version,
      change.receipt ?? null,
    ],
  );
  if (rowCount === 0) return undefined;
  const after = await locked(db, from.id);
  const action =
    change.action ??
    (from.status === to ? "donation.updated" : `donation.${to === "created" ? "reopened" : to}`);
  await audit(db, action, from, after, actor, change.reason);
  return after;
}

/** How long a gift may wait for its donor before it is canceled. */
const ABANDONED_AFTER_S = 24 * 3600;
/** Longer than `confirm` can take, so nothing else looks while it runs. */
const CONFIRMING_S = 60;
/** A payment still open after this needs a person to look. */
const OVERDUE_MS = 24 * 3600 * 1000;

export interface NewGift {
  donor: Actor | null;
  amount: Money;
  schedule: Donation["schedule"];
  restriction: Restriction;
  gateway: GatewayName;
  /** Where the receipt goes, if the donor wants one. */
  receiptEmail: string | null;
  /** For the sanctions list. Asked of large givers only, and not stored. */
  donorName: string | null;
  /** A keyed hash of where the request came from. */
  network: string | null;
  requestKey: string;
  requestHash: string;
}

/** Where a gift's receipt goes; null if the donor gave no address. */
export async function receiptEmailOf(engine: Engine, id: string): Promise<string | null> {
  const { rows } = await engine.pool.query<{ receipt_email: string | null }>(
    "SELECT receipt_email FROM donations WHERE id = $1",
    [id],
  );
  const sealed = rows[0]?.receipt_email ?? null;
  return sealed === null ? null : engine.sealer.open(sealed);
}

/** A donor's row, made at their first gift. Guests get one per gift. */
async function donorFor(db: Queryable, subject: string | null): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO donors (id, subject) VALUES ($1, $2)
     ON CONFLICT (subject) DO UPDATE SET subject = excluded.subject RETURNING id`,
    [uuidV7(), subject],
  );
  return rows[0]?.id ?? "";
}

export interface Engine {
  pool: Pool;
  gateways: Readonly<Record<GatewayName, PaymentGateway>>;
  logger: Logger;
  ledger: Ledger;
  /** For donors' email addresses. */
  sealer: Sealer;
  risk: Risk;
  /** For keyed hashes of cards, phones, emails and networks (D21). */
  fingerprints: Sealer;
  /** How long a donor can take back a gift that no programme has yet. */
  refundWindowHours: number;
}

/**
 * Records a gift and prepares its payment. The same request, sent again,
 * finds the same gift, and finishes what was left undone.
 */
export async function createDonation(engine: Engine, gift: NewGift): Promise<Donation> {
  const { pool } = engine;
  const gateway = engine.gateways[gift.gateway];
  const actor = gift.donor ?? ITSELF;
  const donation = await withTransaction(pool, async (client) => {
    const earlier = await findDonation(client, "request_key", gift.requestKey);
    if (earlier !== undefined) return earlier;
    const id = uuidV7();
    const donorId = await donorFor(client, gift.donor?.id ?? null);
    const { rowCount } = await client.query(
      `INSERT INTO donations (id, donor_id, amount, currency, schedule, restriction, gateway,
                              request_key, request_hash, receipt_email, check_after)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now() + interval '1 hour')
       ON CONFLICT (request_key) DO NOTHING`,
      [
        id,
        donorId,
        toMinorString(gift.amount),
        gift.amount.currency,
        gift.schedule,
        JSON.stringify(gift.restriction),
        gateway.name,
        gift.requestKey,
        gift.requestHash,
        gift.receiptEmail === null ? null : engine.sealer.seal(gift.receiptEmail),
      ],
    );
    if (rowCount === 0) {
      const other = await findDonation(client, "request_key", gift.requestKey);
      if (other === undefined) throw new Error("the conflicting donation is gone");
      return other;
    }
    const created = await locked(client, id);
    await audit(client, "donation.created", null, created, actor);
    await planScreening(client, id, "gift", gift.network);
    return created;
  });
  if (donation.requestHash !== gift.requestHash) {
    throw new HttpProblem(
      422,
      "idempotency_key_reused",
      "This Idempotency-Key was used for another gift.",
    );
  }
  if (donation.status !== "created") return donation;

  const verdict = await screenGift(engine, donation, "gift", { name: gift.donorName ?? undefined });
  if (verdict === "block") return fail(pool, donation, NOT_ACCEPTED);
  const { reference } = await gateway.createIntent({
    donationId: donation.id,
    amount: donation.amount,
    saveCard: donation.schedule === "monthly",
    verifyCard: verdict === "verify",
  });
  const ready = await withTransaction(pool, (client) =>
    move(client, donation, "requires_action", actor, {
      order: reference,
      checkIn: ABANDONED_AFTER_S,
    }),
  );
  return ready ?? (await reload(pool, donation.id));
}

export async function reload(db: Queryable, id: string): Promise<Donation> {
  const donation = await findDonation(db, "id", id);
  if (donation === undefined) throw new Error(`donation ${id} is gone`);
  return donation;
}

/**
 * The donor has entered a card, or their phone number: take the money. Whether it worked is decided
 * by the webhook, or by asking if none comes (`sync`), never by this answer.
 */
export async function confirmDonation(
  engine: Engine,
  donation: Donation,
  actor: Actor,
  { phone, network }: { phone?: string | undefined; network: string | null },
): Promise<Donation> {
  if (donation.status !== "requires_action") return donation;
  // Only one request gets past this, so a double click pays once.
  const processing = await withTransaction(engine.pool, async (client) => {
    const after = await move(client, donation, "processing", actor, { checkIn: CONFIRMING_S });
    if (after !== undefined) await planScreening(client, donation.id, "payment", network);
    return after;
  });
  if (processing === undefined) return reload(engine.pool, donation.id);
  return takePayment(engine, processing, phone);
}

/**
 * Asks the gateway for the money of a gift that is `processing`. Safe to
 * repeat with a card. M-Pesa would ask the donor twice, so there it runs
 * once: only `confirm` has the phone number it needs.
 */
async function takePayment(engine: Engine, donation: Donation, phone?: string): Promise<Donation> {
  const { pool, logger } = engine;
  const gateway = engine.gateways[donation.gateway];
  let savedCard: string | undefined;
  if (donation.monthlyGiftId !== null) {
    const { rows } = await pool.query<{ card_token: string | null }>(
      "SELECT card_token FROM monthly_gifts WHERE id = $1",
      [donation.monthlyGiftId],
    );
    savedCard = rows[0]?.card_token ?? undefined;
    if (savedCard === undefined) return fail(pool, donation, "card_removed");
  }
  let answer;
  try {
    answer = await gateway.confirm({
      donationId: donation.id,
      amount: donation.amount,
      reference: donation.order ?? undefined,
      savedCard,
      phone,
      screen: screenPayer(engine, donation),
    });
  } catch (error) {
    if (error instanceof GatewayRefusal) {
      answer = { outcome: "refused", code: error.code, declined: false } as const;
    } else if (error instanceof GatewayUnclear) {
      // It may have gone through. It stays `processing` until we know.
      logger.warn({ err: error, donation_id: donation.id }, "payment outcome unknown");
      return donation;
    } else throw error;
  }
  switch (answer.outcome) {
    case "accepted":
      await pool.query(
        // The webhook can be quicker than this answer, hence the conditions.
        `UPDATE donations SET gateway_order = coalesce(gateway_order, $3),
           check_after = now() + make_interval(secs => $2)
         WHERE id = $1 AND status = 'processing' AND failure_code IS NULL`,
        [donation.id, gateway.askAfterS, answer.reference ?? null],
      );
      return donation;
    case "refused":
      return fail(pool, donation, answer.code, answer.declined);
    case "not_ready": {
      const { code, declined = false } = answer;
      const back = await withTransaction(pool, async (client) => {
        const after = await move(client, donation, "requires_action", ITSELF, {
          failureCode: code,
          checkIn: ABANDONED_AFTER_S,
        });
        if (after !== undefined && declined) await tellDeclined(client, after, code);
        return after;
      });
      return back ?? reload(pool, donation.id);
    }
  }
}

async function fail(
  pool: Pool,
  donation: Donation,
  failureCode: string,
  declined = false,
): Promise<Donation> {
  const failed = await withTransaction(pool, async (client) => {
    const after = await move(client, donation, "failed", ITSELF, { failureCode });
    if (after !== undefined) {
      await monthlyGiftUnpaid(client, after);
      if (declined) await tellDeclined(client, after, failureCode);
    }
    return after;
  });
  return failed ?? reload(pool, donation.id);
}

const eventFields = (donation: Donation) => ({
  producer: PRODUCER,
  trace_id: eventTraceId(),
  aggregate_id: donation.id,
  aggregate_version: donation.version,
});

/** Says that a try to pay was turned down, and which one it was. */
async function tellDeclined(db: Queryable, donation: Donation, code: string): Promise<void> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM screenings WHERE donation_id = $1 AND stage = 'payment'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [donation.id],
  );
  await enqueue(
    db,
    DonationPaymentDeclinedV1,
    createEvent(DonationPaymentDeclinedV1, {
      ...eventFields(donation),
      payload: {
        donation_id: donation.id,
        donor_id: donation.donorId,
        gateway: donation.gateway,
        amount: donation.amount,
        screening_id: rows[0]?.id ?? null,
        failure_code: code,
      },
    }),
  );
}

const reversalFields = (donation: Donation, reference: string) => ({
  donation_id: donation.id,
  donor_id: donation.donorId,
  gateway: donation.gateway,
  gateway_reference: reference,
});

/** How much of a gift is still ours, and what took the rest. */
async function standing(db: Queryable, donation: Donation) {
  const { rows } = await db.query<{
    what: string;
    status: string;
    amount: bigint;
    reversed: bigint;
  }>(
    `SELECT 'refund' AS what, status, amount, reversed FROM refunds WHERE donation_id = $1
     UNION ALL
     SELECT 'dispute', status, amount, reversed FROM disputes WHERE donation_id = $1`,
    [donation.id],
  );
  const { currency } = donation.amount;
  const reversed = sum(
    rows.map((row) => money(row.reversed, currency)),
    currency,
  );
  return {
    remaining: subtract(donation.amount, reversed),
    /** On its way back, and held by the ledger for that. */
    requested: sum(
      rows
        .filter((row) => row.what === "refund" && row.status === "requested")
        .map((row) => money(row.amount, currency)),
      currency,
    ),
    disputed: rows.some((row) => row.what === "dispute" && row.status === "open"),
    /** Refunded to the donor, but taken out of the books by a dispute instead. */
    refundedUnderDispute: sum(
      rows
        .filter((row) => row.what === "refund" && row.status === "completed")
        .map((row) => money(row.amount - row.reversed, currency)),
      currency,
    ),
  };
}

/** Puts a paid gift in the state its refunds and disputes call for. */
async function settleStatus(
  db: Queryable,
  donation: Donation,
  actor: Actor,
  reason?: string,
  action?: string,
): Promise<Donation> {
  const { remaining, requested, disputed } = await standing(db, donation);
  const to = disputed
    ? "disputed"
    : isZero(remaining)
      ? "refunded"
      : isPositive(requested)
        ? "refund_pending"
        : "succeeded";
  const after = await move(db, donation, to, actor, {
    action,
    ...(reason === undefined ? {} : { reason }),
  });
  if (after === undefined) throw new Error(`donation ${donation.id} changed under its lock`);
  return after;
}

const smaller = (a: Money, b: Money): Money => (isPositive(subtract(a, b)) ? b : a);

async function applyRefund(
  engine: Pick<Engine, "logger">,
  client: PoolClient,
  donation: Donation,
  refund: GatewayRefund,
): Promise<Donation> {
  if (refund.amount !== undefined && refund.amount.currency !== donation.amount.currency) {
    throw new Error(`refund ${refund.reference} is in another currency than its gift`);
  }
  const { rows } = await client.query<{
    id: string;
    status: string;
    amount: bigint;
    requested_by: string | null;
    reason: string | null;
  }>(
    `SELECT id, status, amount, requested_by, reason FROM refunds
     WHERE donation_id = $1 AND (id::text = $2 OR (gateway = $3 AND gateway_reference = $4))
     FOR UPDATE`,
    [donation.id, refund.refundId ?? "", donation.gateway, refund.reference],
  );
  const [ours] = rows;
  if (ours?.status === "completed" || refund.state === "pending") return donation;
  if (refund.state === "failed") {
    if (ours?.status !== "requested") return donation;
    const { id } = ours;
    return endFailedRefund(engine, client, donation, id, "gateway_failed", refund.reference);
  }

  const id = ours?.id ?? uuidV7();
  const amount = refund.amount ?? (ours && money(ours.amount, donation.amount.currency));
  if (amount === undefined) throw new Error(`refund ${refund.reference} has no amount`);
  const { remaining } = await standing(client, donation);
  const reversed = smaller(amount, remaining);
  await client.query(
    `INSERT INTO refunds (id, donation_id, amount, reversed, status, gateway, gateway_reference)
     VALUES ($1, $2, $3, $4, 'completed', $5, $6)
     ON CONFLICT (id) DO UPDATE SET amount = excluded.amount, reversed = excluded.reversed,
       status = 'completed', gateway_reference = excluded.gateway_reference, check_after = NULL`,
    [
      id,
      donation.id,
      toMinorString(amount),
      toMinorString(reversed),
      donation.gateway,
      refund.reference,
    ],
  );
  const by: Actor =
    typeof ours?.requested_by === "string" ? { type: "user", id: ours.requested_by } : ITSELF;
  const after = await settleStatus(client, donation, by, ours?.reason ?? undefined);
  if (after.status === "refunded") {
    await decide(client, donation.id, "approved", ours?.reason ?? "Refunded at the gateway.", by);
  }
  if (isPositive(reversed)) {
    await enqueue(
      client,
      DonationRefundedV1,
      createEvent(DonationRefundedV1, {
        ...eventFields(after),
        payload: {
          ...reversalFields(after, refund.reference),
          refund_id: id,
          amount: reversed,
          fee_returned: refund.feeReturned,
        },
      }),
    );
  }
  return after;
}

/** The gateway took another amount than the donor agreed to. */
class WrongAmount extends Error {}

/**
 * Applies what is new about a gift: what a webhook has told, or else what the
 * gateway says when asked.
 */
export async function sync(
  engine: Engine,
  id: string,
  told?: { reference: string; status: PaymentStatus },
): Promise<Donation> {
  const { pool } = engine;
  const known = await reload(pool, id);
  const gateway = engine.gateways[known.gateway];
  const reference = told?.reference ?? known.order;
  if (reference === null) return known;
  const status = told?.status ?? (await gateway.fetchStatus(reference));
  try {
    return await withTransaction(pool, (client) =>
      applyStatus(engine, client, id, reference, status),
    );
  } catch (error) {
    if (error instanceof WrongAmount && told !== undefined) {
      // Asking would say "paid" without the amount, and we would book it.
      await pool.query(
        `UPDATE donations SET failure_code = 'wrong_amount', check_after = NULL
         WHERE id = $1 AND status = 'processing'`,
        [id],
      );
    }
    throw error;
  }
}

async function applyStatus(
  engine: Engine,
  client: PoolClient,
  id: string,
  reference: string,
  { payment, refunds, card }: PaymentStatus,
): Promise<Donation> {
  const { logger } = engine;
  let donation = await locked(client, id);
  if (payment === undefined) return donation;
  if (donation.order !== null && donation.order !== reference) {
    logger.error({ donation_id: id }, "news of another payment than this gift's");
    throw new Error(`donation ${id} is being paid under another reference`);
  }
  const gateway = engine.gateways[donation.gateway];
  if (["created", "requires_action", "failed", "canceled"].includes(donation.status)) {
    if (payment.state !== "paid") return donation;
    // Only `confirm` takes money. If this happens we hold a gift that nobody
    // has a receipt for, so it must be loud: a person has to look.
    logger.error({ donation_id: id, status: donation.status }, "paid, but not expected to be");
    throw new Error(`donation ${id} is ${donation.status}, but the gateway says it is paid`);
  }
  if (donation.status === "processing") {
    if (payment.state === "pending") return donation;
    if (payment.state === "failed") {
      const failureCode = payment.failureCode ?? "declined";
      const failed = await move(client, donation, "failed", ITSELF, {
        order: reference,
        payment: payment.reference,
        failureCode,
        card,
      });
      if (failed === undefined) throw new Error(`donation ${id} changed under its lock`);
      await monthlyGiftUnpaid(client, failed);
      await tellDeclined(client, failed, failureCode);
      return failed;
    }
    const { currency } = donation.amount;
    if (
      (payment.amount !== undefined &&
        (payment.amount.currency !== currency || !equals(payment.amount, donation.amount))) ||
      payment.fee?.currency !== currency
    ) {
      // Never book an amount nobody agreed to: a person has to look.
      logger.error({ donation_id: id }, "the gateway's amount is not the gift's");
      throw new WrongAmount(`donation ${id}: the gateway's amount is not the gift's`);
    }
    const paid = await move(client, donation, "succeeded", ITSELF, {
      order: reference,
      payment: payment.reference,
      receipt: payment.receipt,
      card,
      // The saved card's token can come a little later than the payment.
      checkIn:
        donation.schedule === "monthly" &&
        donation.monthlyGiftId === null &&
        card?.token === undefined
          ? gateway.askAfterS
          : undefined,
    });
    const receiptNumber = paid?.receiptNumber ?? undefined;
    if (paid === undefined || receiptNumber === undefined) {
      throw new Error(`donation ${id} changed under its lock`);
    }
    donation = paid;
    await enqueue(
      client,
      DonationSucceededV3,
      createEvent(DonationSucceededV3, {
        ...eventFields(paid),
        payload: {
          donation_id: id,
          donor_id: paid.donorId,
          amount: paid.amount,
          fee: payment.fee,
          gateway: paid.gateway,
          gateway_reference: payment.reference,
          method: gateway.method,
          schedule: paid.schedule,
          restriction: paid.restriction,
          receipt_number: receiptNumber,
        },
      }),
    );
    if (paid.monthlyGiftId !== null) await monthlyGiftPaid(client, paid);
  } else if (payment.state === "failed") {
    // Booked already, and not ours to undo on one message's word.
    logger.error(
      { donation_id: id, status: donation.status },
      "a paid gift is said to have failed",
    );
  } else if (donation.receipt === null && payment.receipt !== undefined) {
    // We had asked first, and only the webhook knows the receipt.
    const after = await move(client, donation, donation.status, ITSELF, {
      receipt: payment.receipt,
    });
    if (after === undefined) throw new Error(`donation ${id} changed under its lock`);
    donation = after;
  }
  if (
    donation.schedule === "monthly" &&
    donation.monthlyGiftId === null &&
    card?.token !== undefined
  ) {
    await startMonthlyGift(client, donation, { ...card, token: card.token });
  }
  for (const refund of refunds) {
    donation = await applyRefund(engine, client, donation, refund);
  }
  return donation;
}

/** Applies what only the gateway's callback knows: how a refund of ours ended. */
export async function refundTold(
  engine: Engine,
  gateway: PaymentGateway,
  refundId: string,
  refund: GatewayRefund,
  code: string,
): Promise<void> {
  const { pool, logger } = engine;
  const { rows } = await pool.query<{ donation_id: string }>(
    "SELECT donation_id FROM refunds WHERE id = $1 AND gateway = $2",
    [refundId, gateway.name],
  );
  const id = rows[0]?.donation_id;
  if (id === undefined) return;
  if (refund.state === "pending") {
    // It may have gone back by an earlier request. So it is asked for again.
    logger.error({ donation_id: id, code }, "a refund has not gone through yet");
    return;
  }
  await withTransaction(pool, async (client) =>
    applyRefund(engine, client, await locked(client, id), refund),
  );
}

export interface RefundOrder {
  reason: string;
  actor: Actor;
  /** Pays back what beneficiaries already have. Only finance may name one. */
  coverage?: CoverageSource | undefined;
}

const LEDGER_SAYS: Readonly<Record<string, string>> = {
  gift_disbursed:
    "Beneficiaries have some of this gift, or are about to. It can only be paid back from the reserve.",
  insufficient_funds: "The reserve does not hold enough to pay this back.",
};

/** Asks for the whole of what is left of a gift to go back. Asked twice, it goes back once. */
export async function refundDonation(
  engine: Engine,
  donationId: string,
  { reason, actor, coverage }: RefundOrder,
): Promise<Donation> {
  const refundId = await withTransaction(engine.pool, async (client) => {
    const donation = await findDonation(client, "id", donationId, true);
    if (donation === undefined) throw new HttpProblem(404, "not_found");
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM refunds WHERE donation_id = $1 AND status = 'requested'",
      [donationId],
    );
    if (rows[0] !== undefined) return rows[0].id;
    if (donation.status === "refunded") return undefined;
    if (donation.status !== "succeeded") {
      throw new HttpProblem(
        409,
        "not_refundable",
        `A gift that is ${donation.status} cannot be refunded.`,
      );
    }
    if (!engine.gateways[donation.gateway].refundable(donation)) {
      throw new HttpProblem(
        409,
        "refund_not_supported",
        "M-Pesa takes a payment back by its receipt, and we have none for this gift.",
      );
    }
    const { remaining } = await standing(client, donation);
    const id = uuidV7();
    await client.query(
      `INSERT INTO refunds (id, donation_id, amount, status, gateway, requested_by, reason,
                            coverage_source, check_after)
       VALUES ($1, $2, $3, 'requested', $4, $5, $6, $7, now() + make_interval(secs => $8))`,
      [
        id,
        donationId,
        toMinorString(remaining),
        donation.gateway,
        actor.id,
        reason,
        coverage ?? null,
        CONFIRMING_S,
      ],
    );
    await settleStatus(client, donation, actor, reason, "donation.refund_requested");
    return id;
  });
  const refusal = refundId === undefined ? undefined : await sendRefund(engine, refundId);
  if (refusal !== undefined) throw new HttpProblem(409, refusal, LEDGER_SAYS[refusal]);
  return reload(engine.pool, donationId);
}

/**
 * Takes a requested refund further: the ledger sets the money aside, then the
 * gateway gives it back. Safe to repeat. Returns the ledger's reason if it
 * said no; then nothing has moved.
 */
export async function sendRefund(engine: Engine, refundId: string): Promise<string | undefined> {
  const { pool, logger, ledger } = engine;
  const { rows } = await pool.query<{
    donation_id: string;
    amount: bigint;
    status: string;
    held: boolean;
    coverage_source: CoverageSource | null;
    created_at: Date;
  }>(
    `SELECT donation_id, amount, status, held, coverage_source, created_at
     FROM refunds WHERE id = $1`,
    [refundId],
  );
  const [refund] = rows;
  if (refund?.status !== "requested") return undefined;
  const donation = await reload(pool, refund.donation_id);
  const amount = money(refund.amount, donation.amount.currency);

  if (!refund.held) {
    try {
      await ledger.holdRefund({
        refundId,
        donationId: donation.id,
        amount,
        coverage: refund.coverage_source,
      });
    } catch (error) {
      if (error instanceof LedgerRefusal) {
        await refundFailed(engine, donation.id, refundId, error.code);
        return error.code;
      }
      if (!(error instanceof LedgerUnclear)) throw error;
      // It stays `refund_pending`, and is asked again with the same id.
      logger.warn({ err: error, donation_id: donation.id }, "refund not held yet");
      return undefined;
    }
    await pool.query("UPDATE refunds SET held = true WHERE id = $1", [refundId]);
  }

  const gateway = engine.gateways[donation.gateway];
  let refusal: string | undefined;
  try {
    await gateway.refund({
      refundId,
      paymentReference: donation.payment ?? "",
      receipt: donation.receipt,
      amount,
    });
  } catch (error) {
    if (error instanceof GatewayRefusal) refusal = error.code;
    else if (error instanceof GatewayUnclear) {
      logger.warn({ err: error, donation_id: donation.id }, "refund outcome unknown");
      return undefined;
    } else throw error;
  }
  if (Date.now() - refund.created_at.getTime() > OVERDUE_MS) {
    logger.error({ donation_id: donation.id }, "a refund is still open after a day");
  }
  // Also after a no: it can mean that an earlier try went through.
  if (!gateway.refundsByWebhook) await sync(engine, donation.id);
  if (refusal !== undefined) await refundFailed(engine, donation.id, refundId, refusal);
  return undefined;
}

const refundFailed = (engine: Engine, donationId: string, refundId: string, code: string) =>
  withTransaction(engine.pool, async (client) =>
    endFailedRefund(engine, client, await locked(client, donationId), refundId, code),
  );

/** A refund that will not happen: the gift is as it was, and the ledger frees its money. */
async function endFailedRefund(
  { logger }: Pick<Engine, "logger">,
  client: PoolClient,
  donation: Donation,
  refundId: string,
  code: string,
  reference?: string,
): Promise<Donation> {
  const { rows } = await client.query<{ held: boolean; amount: bigint }>(
    `UPDATE refunds SET status = 'failed', failure_code = $2, check_after = NULL,
       gateway_reference = coalesce($3, gateway_reference)
     WHERE id = $1 AND status = 'requested' RETURNING held, amount`,
    [refundId, code, reference ?? null],
  );
  const [refund] = rows;
  if (refund === undefined) return donation;
  const after = await settleStatus(client, donation, ITSELF, code, "donation.refund_failed");
  if (!refund.held) return after;
  logger.error({ donation_id: donation.id, code }, "the gateway refused a refund");
  if (after.status === "disputed") {
    // The dispute took nothing, because the refund had it. Free, it could be
    // spent while the donor's bank takes it too. A person has to look.
    logger.error({ donation_id: donation.id }, "a failed refund stays held during a dispute");
    return after;
  }
  await enqueue(
    client,
    DonationRefundFailedV1,
    createEvent(DonationRefundFailedV1, {
      ...eventFields(after),
      payload: {
        donation_id: donation.id,
        donor_id: donation.donorId,
        gateway: donation.gateway,
        refund_id: refundId,
        amount: money(refund.amount, donation.amount.currency),
      },
    }),
  );
  return after;
}

/** Reads a dispute from the gateway and applies what is new. */
export async function syncDispute(
  engine: Engine,
  gateway: PaymentGateway,
  reference: string,
): Promise<void> {
  const { pool, logger } = engine;
  const dispute = await gateway.fetchDispute(reference);
  const found = await findDonation(pool, "gateway_payment", dispute.paymentReference);
  if (found?.gateway !== gateway.name) {
    // Another app's payment on this account. If it is ours, and its own news
    // is still on the way, the daily look at disputes finds it.
    logger.warn({ dispute: reference }, "dispute about a payment we do not know");
    return;
  }
  if (dispute.amount.currency !== found.amount.currency) {
    throw new Error(`dispute ${reference} is in another currency than its gift`);
  }
  await withTransaction(pool, (client) => applyDispute(client, found.id, dispute));
}

async function applyDispute(
  client: PoolClient,
  donationId: string,
  dispute: GatewayDispute,
): Promise<void> {
  let donation = await locked(client, donationId);
  const { rows } = await client.query<{ id: string; status: string; reversed: bigint }>(
    "SELECT id, status, reversed FROM disputes WHERE gateway = $1 AND gateway_reference = $2",
    [donation.gateway, dispute.reference],
  );
  let [record] = rows;
  if (record === undefined) {
    // Nobody may spend money that is in question, at whatever stage.
    // What is on its way back already is held, and cannot be spent either.
    const { remaining, requested } = await standing(client, donation);
    const reversed = smaller(dispute.amount, subtract(remaining, requested));
    record = { id: uuidV7(), status: "open", reversed: reversed.amount };
    await client.query(
      `INSERT INTO disputes (id, donation_id, amount, reversed, status, gateway, gateway_reference)
       VALUES ($1, $2, $3, $4, 'open', $5, $6)`,
      [
        record.id,
        donationId,
        toMinorString(dispute.amount),
        toMinorString(reversed),
        donation.gateway,
        dispute.reference,
      ],
    );
    donation = await settleStatus(client, donation, ITSELF);
    if (isPositive(reversed)) {
      await enqueue(
        client,
        DonationDisputedV1,
        createEvent(DonationDisputedV1, {
          ...eventFields(donation),
          payload: {
            ...reversalFields(donation, dispute.reference),
            dispute_id: record.id,
            amount: reversed,
          },
        }),
      );
    }
  }
  if (record.status !== "open" || dispute.state === "open") return;

  const taken = money(record.reversed, donation.amount.currency);
  let reinstated = money(0n, donation.amount.currency);
  if (dispute.state === "won") {
    // What was refunded meanwhile does not come back.
    const { refundedUnderDispute } = await standing(client, donation);
    reinstated = subtract(taken, smaller(refundedUnderDispute, taken));
  }
  await client.query("UPDATE disputes SET status = $2, reversed = $3 WHERE id = $1", [
    record.id,
    dispute.state,
    toMinorString(subtract(taken, reinstated)),
  ]);
  donation = await settleStatus(client, donation, ITSELF);
  await enqueue(
    client,
    DonationDisputeClosedV1,
    createEvent(DonationDisputeClosedV1, {
      ...eventFields(donation),
      payload: {
        ...reversalFields(donation, dispute.reference),
        dispute_id: record.id,
        outcome: dispute.state,
        reinstated,
      },
    }),
  );
}

/** Takes the next step for a gift nobody has told us about for a while. */
export async function advance(engine: Engine, id: string): Promise<void> {
  const { pool, logger } = engine;
  const donation = await reload(pool, id);
  const gateway = engine.gateways[donation.gateway];
  const cancel = () =>
    withTransaction(pool, (client) => move(client, donation, "canceled", ITSELF));
  switch (donation.status) {
    case "created": {
      if (donation.monthlyGiftId === null) {
        await cancel();
        return;
      }
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM monthly_gifts WHERE id = $1",
        [donation.monthlyGiftId],
      );
      // The donor stopped giving just before this one was sent.
      if (rows[0]?.status !== "active") {
        await cancel();
        return;
      }
      const { reference } = await gateway.createIntent({
        donationId: id,
        amount: donation.amount,
        saveCard: false,
        // The donor is not there to answer their bank.
        verifyCard: false,
      });
      // The card is saved, so there is nothing for the donor to do.
      const processing = await withTransaction(pool, (client) =>
        move(client, donation, "processing", ITSELF, { order: reference, checkIn: CONFIRMING_S }),
      );
      if (processing !== undefined) await takePayment(engine, processing);
      return;
    }
    case "requires_action":
      // Nobody can pay it after this: `confirm` needs it as it was.
      await cancel();
      return;
    case "processing": {
      const after = await sync(engine, id);
      if (after.status !== "processing") return;
      if (Date.now() - after.createdAt.getTime() > OVERDUE_MS) {
        // Not failed: nobody has said so. A person can look it up at the gateway.
        logger.error({ donation_id: id }, "a payment is still open after a day");
      }
      // M-Pesa never answered the request: only its callback can tell.
      if (after.order === null) return;
      const { payment } = await gateway.fetchStatus(after.order);
      // Our request never arrived. The gateway takes the money for an order once.
      if (payment === undefined) await takePayment(engine, after);
      return;
    }
    case "succeeded":
    case "refund_pending":
    case "refunded":
    case "disputed":
      await sync(engine, id);
      return;
    case "failed":
    case "canceled":
      // Over. Nothing is pending.
      return;
  }
}
