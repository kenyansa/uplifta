// What is left of each gift. unallocated_donations holds the money; this says
// whose it is and where it may go. Every entry that touches that account goes
// with a movement here, in the same transaction.
//
// Locks are always taken in this order: gifts, then account balances.
import type { EventOf, giftRestriction, DonationSucceededV3 } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import {
  compare,
  isPositive,
  money,
  subtract,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import type { z } from "zod";
import { LedgerError } from "./errors.ts";

export type Restriction = z.output<typeof giftRestriction>;
export type PayoutCountry = Extract<Restriction, { kind: "country" }>["country"];
type Gift = EventOf<typeof DonationSucceededV3>["payload"];

/** Records a gift the books have just received. */
export async function recordGift(
  db: Queryable,
  entryId: string,
  { donation_id, amount, restriction }: Pick<Gift, "donation_id" | "amount" | "restriction">,
): Promise<void> {
  await db.query(
    `INSERT INTO gifts (donation_id, currency, amount, country, programme_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      donation_id,
      amount.currency,
      toMinorString(amount),
      restriction.kind === "country" ? restriction.country : null,
      restriction.kind === "programme" ? restriction.programme_id : null,
    ],
  );
  await moveGift(db, { entryId, donationId: donation_id, change: amount });
}

const tooMuch = (donationId: string) =>
  new LedgerError(
    "gift_already_allocated",
    `Gift ${donationId} does not have that much left outside a programme.`,
  );

/** Locks a gift before its money goes back, or comes back after a dispute. */
export async function lockGift(db: Queryable, donationId: string): Promise<void> {
  const { rowCount } = await db.query("SELECT FROM gifts WHERE donation_id = $1 FOR UPDATE", [
    donationId,
  ]);
  if (rowCount === 0) throw new LedgerError("gift_not_found", `There is no gift ${donationId}.`);
}

/** Refuses to take more from a gift than is left of it, before anything is booked. */
export async function checkLeft(db: Queryable, donationId: string, wanted: Money): Promise<void> {
  const { rows } = await db.query<{ available: bigint; currency: CurrencyCode }>(
    "SELECT available, currency FROM gifts WHERE donation_id = $1",
    [donationId],
  );
  const [gift] = rows;
  const enough =
    gift?.currency === wanted.currency &&
    compare(money(gift.available, gift.currency), wanted) >= 0;
  if (!enough) throw tooMuch(donationId);
}

/**
 * Refuses to bring back more than this dispute took. A dispute the books
 * refused took nothing, so winning it must not add anything.
 */
export async function checkDisputed(
  db: Queryable,
  donationId: string,
  disputeId: string,
  back: Money,
): Promise<void> {
  const { rowCount } = await db.query(
    `SELECT FROM gift_movements m
     JOIN journal_entries e ON e.id = m.entry_id
     JOIN gifts g ON g.donation_id = m.donation_id
     WHERE m.donation_id = $1 AND e.source_type = 'donation_dispute' AND e.source_id = $2
       AND e.posting_kind = 'disputed' AND g.currency = $3 AND -m.change >= $4::bigint`,
    [donationId, disputeId, back.currency, toMinorString(back)],
  );
  if (rowCount === 0) {
    throw new LedgerError(
      "dispute_not_booked",
      `Dispute ${disputeId} did not take that much from gift ${donationId}.`,
    );
  }
}

export interface Movement {
  entryId: string;
  donationId: string;
  /** More than zero: available again. Less: gone. */
  change: Money;
  /** When it went to a programme. */
  allocation?: { id: string; fundAmount: Money };
}

/**
 * Changes what is left of a gift. Refused when it would take more than that:
 * the rest is with a programme, and other gifts must not pay for it (D22).
 */
export async function moveGift(db: Queryable, movement: Movement): Promise<void> {
  const { entryId, donationId, change, allocation } = movement;
  const { rowCount } = await db.query(
    `UPDATE gifts SET available = available + $2::bigint,
       allocated = allocated - CASE WHEN $3 THEN $2::bigint ELSE 0 END
     WHERE donation_id = $1 AND available + $2::bigint >= 0
       AND ($3 OR available + $2::bigint <= amount - allocated)`,
    [donationId, toMinorString(change), allocation !== undefined],
  );
  if (rowCount === 0) {
    throw tooMuch(donationId);
  }
  await db.query(
    `INSERT INTO gift_movements (entry_id, donation_id, change, allocation_id, fund_amount)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      entryId,
      donationId,
      toMinorString(change),
      allocation?.id ?? null,
      allocation === undefined ? null : toMinorString(allocation.fundAmount),
    ],
  );
}

export interface Part {
  donationId: string;
  amount: Money;
}

/** The most gifts one allocation draws from. Its event names them all. */
export const MAX_GIFTS = 1000;

/**
 * Locks gifts that may go to this programme and takes `wanted` from them:
 * first those given for it or its country, then those for anywhere, each
 * oldest first. Gifts that can go elsewhere are so kept for elsewhere.
 */
export async function takeGifts(
  db: Queryable,
  programme: { id: string; country: PayoutCountry },
  wanted: Money,
): Promise<Part[]> {
  const { rows } = await db.query<{ donation_id: string; available: bigint }>(
    `SELECT donation_id, available FROM gifts
     WHERE available > 0 AND currency = $1
       AND (programme_id = $2 OR country = $3 OR (programme_id IS NULL AND country IS NULL))
     ORDER BY (programme_id IS NULL AND country IS NULL), received_at, donation_id
     LIMIT $4 FOR UPDATE`,
    [wanted.currency, programme.id, programme.country, MAX_GIFTS],
  );
  const parts: Part[] = [];
  let missing = wanted;
  for (const row of rows) {
    if (!isPositive(missing)) break;
    const available = money(row.available, wanted.currency);
    const amount = compare(available, missing) < 0 ? available : missing;
    parts.push({ donationId: row.donation_id, amount });
    missing = subtract(missing, amount);
  }
  if (isPositive(missing)) {
    throw rows.length === MAX_GIFTS
      ? new LedgerError(
          "too_many_gifts",
          `That needs more than ${String(MAX_GIFTS)} gifts. Allocate it in smaller amounts.`,
        )
      : new LedgerError(
          "insufficient_funds",
          `Not that much ${wanted.currency} is waiting that may go to this programme.`,
        );
  }
  return parts;
}

export interface Waiting {
  restriction: Restriction;
  amount: Money;
  gifts: number;
  oldestAt: Date;
}

/** The money that waits to be allocated, by currency and restriction. */
export async function waitingGifts(db: Queryable): Promise<Waiting[]> {
  const { rows } = await db.query<{
    currency: CurrencyCode;
    country: PayoutCountry | null;
    programme_id: string | null;
    total: bigint;
    gifts: number;
    oldest_at: Date;
  }>(
    `SELECT currency, country, programme_id, sum(available)::bigint AS total,
            count(*)::int AS gifts, min(received_at) AS oldest_at
     FROM gifts WHERE available > 0
     GROUP BY currency, country, programme_id
     ORDER BY currency, country NULLS FIRST, programme_id NULLS FIRST`,
  );
  return rows.map((row) => ({
    restriction:
      row.programme_id !== null
        ? { kind: "programme", programme_id: row.programme_id }
        : row.country !== null
          ? { kind: "country", country: row.country }
          : { kind: "unrestricted" },
    amount: money(row.total, row.currency),
    gifts: row.gifts,
    oldestAt: row.oldest_at,
  }));
}
