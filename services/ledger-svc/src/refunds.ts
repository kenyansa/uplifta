// Giving gifts back (ADR-0007). donation-svc asks for a hold before it asks
// the gateway for a refund. In one transaction, and under the same locks that
// a payout's reservation takes, the hold
//   1. takes the gift back from its programmes, as far as it is still there,
//   2. moves it to refund_clearing, where nothing else can spend it.
// When the gateway has given the money back, the hold is booked against what
// the gateway owes us; if it will not, the hold is released.
//
// A fund is one pool, so it cannot say whose dollar a payout used. The rule:
// oldest first. A gift is untouched while the fund still holds it and
// everything that came after it.
import { recordAudit } from "@uplifta/audit-client";
import { AllocationReversedV1, createEvent } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import {
  add,
  allocate as split,
  compare,
  equals,
  isPositive,
  isZero,
  money,
  negate,
  subtract,
  sum,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { LEDGER, auditedBy, type Actor } from "./audit.ts";
import {
  FUND_CURRENCY,
  FX_CLEARING,
  FX_ROUNDING,
  feeAdjustments,
  gatewayReceivable,
  generalReserve,
  payoutReserved,
  processingFees,
  programmeFund,
  refundClearing,
  unallocatedDonations,
} from "./chart.ts";
import { LedgerError } from "./errors.ts";
import { lockGift, moveGift, type PayoutCountry } from "./gifts.ts";
import { isBooked, lockBalances, move, postEntry, type Line } from "./posting.ts";

/** Whether a gift's money has been used for payouts. */
export type Disbursement = "not_started" | "pending" | "disbursed";

export interface AllocatedPart {
  allocationId: string;
  programmeId: string;
  country: PayoutCountry;
  amount: Money;
  fundAmount: Money;
  fxRateId: string | null;
  disbursement: Disbursement;
}

interface PartRow {
  allocation_id: string;
  programme_id: string;
  country: PayoutCountry;
  currency: CurrencyCode;
  amount: bigint;
  fund_amount: bigint;
  fx_rate_id: string | null;
  newer: bigint;
  fund: bigint;
  reserved: bigint;
}

/** Where a gift is, newest part first. Parts that were taken back are not in it. */
export async function partsOf(db: Queryable, donationId: string): Promise<AllocatedPart[]> {
  const { rows } = await db.query<PartRow>(
    `WITH live AS NOT MATERIALIZED (
       SELECT a.id, a.programme_id, a.created_at, a.currency, a.fx_rate_id, m.donation_id,
              -m.change AS amount, m.fund_amount
       FROM allocations a JOIN gift_movements m ON m.allocation_id = a.id AND m.change < 0
       WHERE NOT EXISTS (SELECT FROM allocation_reversals r
                         WHERE r.allocation_id = a.id AND r.donation_id = m.donation_id))
     SELECT part.id AS allocation_id, part.programme_id, p.country, part.currency, part.amount,
            part.fund_amount, part.fx_rate_id, newer.total AS newer,
            f.balance AS fund, r.balance AS reserved
     FROM live part
     JOIN programmes p ON p.id = part.programme_id
     JOIN account_balances f ON f.account_code = 'programme_fund:' || p.id AND f.currency = $2
     JOIN account_balances r ON r.account_code = 'payout_reserved:' || p.id AND r.currency = $2
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(n.fund_amount), 0)::bigint AS total FROM live n
       WHERE n.programme_id = part.programme_id
         AND (n.created_at, n.id, n.donation_id) > (part.created_at, part.id, part.donation_id)
     ) newer
     WHERE part.donation_id = $1
     ORDER BY part.created_at DESC, part.id DESC`,
    [donationId, FUND_CURRENCY],
  );
  return rows.map((row) => {
    const [newer, own, fund, reserved] = [row.newer, row.fund_amount, row.fund, row.reserved].map(
      (amount) => money(amount, FUND_CURRENCY),
    ) as [Money, Money, Money, Money];
    return {
      allocationId: row.allocation_id,
      programmeId: row.programme_id,
      country: row.country,
      amount: money(row.amount, row.currency),
      fundAmount: own,
      fxRateId: row.fx_rate_id,
      disbursement:
        compare(add(newer, own), fund) <= 0
          ? "not_started"
          : compare(newer, add(fund, reserved)) >= 0
            ? "disbursed"
            : "pending",
    };
  });
}

export interface GiftStatus {
  /** Not with any programme. */
  available: Money;
  parts: AllocatedPart[];
  /** The furthest that any part of it has come; null while it is with no programme. */
  disbursement: Disbursement | null;
}

export async function giftStatus(
  db: Queryable,
  donationId: string,
): Promise<GiftStatus | undefined> {
  const { rows } = await db.query<{ available: bigint; currency: CurrencyCode }>(
    "SELECT available, currency FROM gifts WHERE donation_id = $1",
    [donationId],
  );
  const [gift] = rows;
  if (gift === undefined) return undefined;
  const parts = await partsOf(db, donationId);
  const furthest = (["disbursed", "pending", "not_started"] as const).find((state) =>
    parts.some((part) => part.disbursement === state),
  );
  return {
    available: money(gift.available, gift.currency),
    parts,
    disbursement: furthest ?? null,
  };
}

async function availableOf(db: Queryable, donationId: string, currency: CurrencyCode) {
  const { rows } = await db.query<{ available: bigint }>(
    "SELECT available FROM gifts WHERE donation_id = $1 AND currency = $2",
    [donationId, currency],
  );
  const [gift] = rows;
  if (gift === undefined) {
    throw new LedgerError("refund_mismatch", `Gift ${donationId} is in another currency.`);
  }
  return money(gift.available, currency);
}

/** Takes one part of a gift back from its programme, at the rate it went there. */
async function reverse(
  db: Queryable,
  refundId: string,
  donationId: string,
  part: AllocatedPart,
  actor: Actor,
): Promise<void> {
  const { allocationId, programmeId, amount, fundAmount, fxRateId } = part;
  const unallocated = unallocatedDonations(amount.currency);
  let lines: Line[];
  if (fxRateId === null) {
    lines = move(programmeFund(programmeId), unallocated, amount);
  } else if (isZero(fundAmount)) {
    // It was too small to be worth a cent, so the fund never had it.
    lines = move(FX_ROUNDING, unallocated, amount);
  } else {
    lines = [
      ...move(programmeFund(programmeId), FX_CLEARING, fundAmount),
      ...move(FX_CLEARING, unallocated, amount),
    ];
  }
  const { entry } = await postEntry(
    db,
    {
      sourceType: "allocation_reversal",
      sourceId: `${allocationId}:${donationId}`,
      postingKind: "deallocated",
      fxRateId: isZero(fundAmount) ? null : fxRateId,
      lines,
    },
    actor,
  );
  await moveGift(db, {
    entryId: entry.id,
    donationId,
    change: amount,
    allocation: { id: allocationId, fundAmount },
  });
  await db.query(
    `INSERT INTO allocation_reversals (allocation_id, donation_id, refund_id, entry_id)
     VALUES ($1, $2, $3, $4)`,
    [allocationId, donationId, refundId, entry.id],
  );
  await enqueue(
    db,
    AllocationReversedV1,
    createEvent(AllocationReversedV1, {
      occurred_at: entry.postedAt.toISOString(),
      producer: "ledger-svc",
      trace_id: eventTraceId(),
      aggregate_id: allocationId,
      // `allocation.made` is 1. Gifts leave one allocation in no set order.
      aggregate_version: 2,
      payload: {
        allocation_id: allocationId,
        programme_id: programmeId,
        country: part.country,
        donation_id: donationId,
        refund_id: refundId,
        amount,
        fund_amount: fundAmount,
        fx_rate_id: fxRateId,
      },
    }),
  );
  await recordAudit(db, {
    ...auditedBy(actor),
    action: "allocation.reversed",
    target: { type: "allocation", id: allocationId },
    before: { ...part, donation_id: donationId },
    after: { refund_id: refundId, donation_id: donationId, status: "reversed" },
  });
}

/**
 * Makes `wanted` of a locked gift available by taking it back from its
 * programmes, newest first. Returns what is missing: that part has been
 * reserved for payouts, or paid.
 */
async function bringBack(
  db: Queryable,
  refundId: string,
  donationId: string,
  wanted: Money,
  actor: Actor,
): Promise<Money> {
  const { currency } = wanted;
  const none = money(0n, currency);
  let missing = subtract(wanted, await availableOf(db, donationId, currency));
  if (!isPositive(missing)) return none;

  // Every balance this refund may touch, at once and in the usual order: one
  // by one they could deadlock. From here no payout can reserve this money.
  const programmes = [...new Set((await partsOf(db, donationId)).map((part) => part.programmeId))];
  await lockBalances(db, [
    ...programmes.flatMap((id) => [
      { account: programmeFund(id), currency: FUND_CURRENCY },
      { account: payoutReserved(id), currency: FUND_CURRENCY },
    ]),
    { account: FX_CLEARING, currency: FUND_CURRENCY },
    ...[
      FX_CLEARING,
      FX_ROUNDING,
      feeAdjustments(currency),
      gatewayReceivable(currency),
      generalReserve(currency),
      processingFees(currency),
      refundClearing(currency),
      unallocatedDonations(currency),
    ].map((account) => ({ account, currency })),
  ]);
  for (const part of await partsOf(db, donationId)) {
    if (!isPositive(missing)) break;
    if (part.disbursement !== "not_started") continue;
    await reverse(db, refundId, donationId, part, actor);
    missing = subtract(missing, part.amount);
  }
  return isPositive(missing) ? missing : none;
}

export const COVERAGE_SOURCES = ["general_reserve"] as const;
export type CoverageSource = (typeof COVERAGE_SOURCES)[number];

export interface NewHold {
  refundId: string;
  donationId: string;
  amount: Money;
  /** Pays for what has gone to beneficiaries. Without it, such a refund is refused. */
  coverage: CoverageSource | null;
}

export interface Hold {
  refundId: string;
  donationId: string;
  fromGift: Money;
  fromReserve: Money;
  coverage: CoverageSource | null;
}

async function holdById(db: Queryable, refundId: string): Promise<Hold | undefined> {
  const { rows } = await db.query<{
    donation_id: string;
    currency: CurrencyCode;
    from_gift: bigint;
    from_reserve: bigint;
    coverage_source: CoverageSource | null;
  }>(
    `SELECT h.donation_id, g.currency, h.from_gift, h.from_reserve, h.coverage_source
     FROM refund_holds h JOIN gifts g USING (donation_id) WHERE h.id = $1`,
    [refundId],
  );
  const [row] = rows;
  return (
    row && {
      refundId,
      donationId: row.donation_id,
      fromGift: money(row.from_gift, row.currency),
      fromReserve: money(row.from_reserve, row.currency),
      coverage: row.coverage_source,
    }
  );
}

const key = (refundId: string, postingKind: "held" | "refunded" | "released") => ({
  sourceType: "donation_refund",
  sourceId: refundId,
  postingKind,
});

/** What the reserve has paid for this gift already. */
async function coveredBefore(db: Queryable, donationId: string, currency: CurrencyCode) {
  const { rows } = await db.query<{ total: bigint }>(
    `SELECT coalesce(sum(h.from_reserve), 0)::bigint AS total FROM refund_holds h
     WHERE h.donation_id = $1 AND NOT EXISTS (
       SELECT FROM journal_entries e WHERE e.source_type = 'donation_refund'
         AND e.source_id = h.id::text AND e.posting_kind = 'released')`,
    [donationId],
  );
  return money(rows[0]?.total ?? 0n, currency);
}

/** Sets money aside for a refund. Repeating it changes nothing. */
export const holdRefund = (
  pool: Pool,
  { refundId, donationId, amount, coverage }: NewHold,
  actor: Actor,
): Promise<{ hold: Hold; created: boolean }> =>
  withTransaction(pool, async (client) => {
    await lockGift(client, donationId);
    const earlier = await holdById(client, refundId);
    if (earlier !== undefined) {
      const total = add(earlier.fromGift, earlier.fromReserve);
      const same =
        earlier.donationId === donationId &&
        total.currency === amount.currency &&
        equals(total, amount);
      if (!same || (await isBooked(client, key(refundId, "released")))) {
        throw new LedgerError("posting_conflict", `Refund ${refundId} was already held.`);
      }
      return { hold: earlier, created: false };
    }

    const { currency } = amount;
    const fromReserve = await bringBack(client, refundId, donationId, amount, actor);
    if (isPositive(fromReserve)) {
      // Rolls back what was taken back above: all of the gift, or nothing.
      if (coverage === null) {
        throw new LedgerError(
          "gift_disbursed",
          "Some of this gift is reserved for beneficiaries, or has been paid to them.",
        );
      }
      const allocated = sum(
        (await partsOf(client, donationId)).map((part) => part.amount),
        currency,
      );
      const covered = add(await coveredBefore(client, donationId, currency), fromReserve);
      if (compare(covered, allocated) > 0) {
        throw new LedgerError("refund_mismatch", "That is more than is left of this gift.");
      }
    }
    const fromGift = subtract(amount, fromReserve);
    const { entry } = await postEntry(
      client,
      {
        ...key(refundId, "held"),
        fxRateId: null,
        lines: [
          ...move(unallocatedDonations(currency), refundClearing(currency), fromGift),
          ...move(generalReserve(currency), refundClearing(currency), fromReserve),
        ],
      },
      actor,
    );
    if (isPositive(fromGift)) {
      await moveGift(client, { entryId: entry.id, donationId, change: negate(fromGift) });
    }
    const hold: Hold = {
      refundId,
      donationId,
      fromGift,
      fromReserve,
      coverage: isPositive(fromReserve) ? coverage : null,
    };
    await client.query(
      `INSERT INTO refund_holds (id, donation_id, from_gift, from_reserve, coverage_source)
       VALUES ($1, $2, $3, $4, $5)`,
      [refundId, donationId, toMinorString(fromGift), toMinorString(fromReserve), hold.coverage],
    );
    await recordAudit(client, {
      ...auditedBy(actor),
      action: "refund.held",
      target: { type: "donation", id: donationId },
      before: null,
      after: hold,
    });
    return { hold, created: true };
  });

/**
 * The gateway's fee on what went back, less what it returned: a cost of
 * refunding, not of raising money, so it gets an account of its own. A gift
 * refunded in parts can be a cent off its exact share.
 */
async function absorbedFee(
  db: Queryable,
  donationId: string,
  back: Money,
  returned: Money,
): Promise<Money> {
  const { currency } = back;
  const { rows } = await db.query<{ fee: bigint; amount: bigint }>(
    `SELECT g.amount, coalesce(sum(l.amount), 0)::bigint AS fee
     FROM gifts g
     LEFT JOIN journal_entries e ON e.source_type = 'donation'
       AND e.source_id = g.donation_id::text AND e.posting_kind = 'received'
     LEFT JOIN journal_lines l ON l.entry_id = e.id AND l.account_code = $2 AND l.side = 'debit'
     WHERE g.donation_id = $1 GROUP BY g.amount`,
    [donationId, processingFees(currency)],
  );
  const none = money(0n, currency);
  const [row] = rows;
  if (row === undefined || row.fee === 0n) return none;
  const rest = subtract(money(row.amount, currency), back);
  const [share] = split(money(row.fee, currency), [back.amount, rest.amount]);
  const absorbed = subtract(share ?? none, returned);
  return isPositive(absorbed) ? absorbed : none;
}

/**
 * The money has gone back to the donor. It comes from its hold. A refund made
 * in the gateway's own dashboard has none, and is taken back from the
 * programme now; if it has been paid out, the books refuse it (D22).
 */
export async function bookRefund(
  db: Queryable,
  refund: { refundId: string; donationId: string; amount: Money; feeReturned: Money },
): Promise<void> {
  const { refundId, donationId, amount, feeReturned } = refund;
  const { currency } = amount;
  await lockGift(db, donationId);
  if (await isBooked(db, key(refundId, "refunded"))) return;

  const hold = await holdById(db, refundId);
  const held = hold !== undefined && !(await isBooked(db, key(refundId, "released")));
  if (held) {
    const total = add(hold.fromGift, hold.fromReserve);
    if (hold.donationId !== donationId || total.currency !== currency || !equals(total, amount)) {
      throw new LedgerError("refund_mismatch", `Refund ${refundId} is not what was held for it.`);
    }
  } else if (isPositive(await bringBack(db, refundId, donationId, amount, LEDGER))) {
    throw new LedgerError(
      "gift_already_allocated",
      `Gift ${donationId} has gone to beneficiaries, and other gifts do not pay for it.`,
    );
  }
  const absorbed = await absorbedFee(db, donationId, amount, feeReturned);
  const { entry } = await postEntry(
    db,
    {
      ...key(refundId, "refunded"),
      fxRateId: null,
      lines: [
        ...move(
          held ? refundClearing(currency) : unallocatedDonations(currency),
          gatewayReceivable(currency),
          amount,
        ),
        ...move(gatewayReceivable(currency), processingFees(currency), feeReturned),
        ...move(feeAdjustments(currency), processingFees(currency), absorbed),
      ],
    },
    LEDGER,
  );
  if (!held) await moveGift(db, { entryId: entry.id, donationId, change: negate(amount) });
}

/** The gateway would not give it back: the money is free again, where it came from. */
export async function releaseHold(
  db: Queryable,
  { refundId, donationId }: { refundId: string; donationId: string },
): Promise<void> {
  await lockGift(db, donationId);
  const hold = await holdById(db, refundId);
  if (hold?.donationId !== donationId) return;
  if (await isBooked(db, key(refundId, "refunded"))) return;
  if (await isBooked(db, key(refundId, "released"))) return;
  const { fromGift, fromReserve } = hold;
  const clearing = refundClearing(fromGift.currency);
  const { entry } = await postEntry(
    db,
    {
      ...key(refundId, "released"),
      fxRateId: null,
      lines: [
        ...move(clearing, unallocatedDonations(fromGift.currency), fromGift),
        ...move(clearing, generalReserve(fromGift.currency), fromReserve),
      ],
    },
    LEDGER,
  );
  if (isPositive(fromGift)) {
    await moveGift(db, { entryId: entry.id, donationId, change: fromGift });
  }
  await recordAudit(db, {
    ...auditedBy(LEDGER),
    action: "refund.released",
    target: { type: "donation", id: donationId },
    before: hold,
    after: null,
  });
}
