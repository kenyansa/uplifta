// Monthly gifts (ING-1): the first is paid like any other and saves the card;
// after that we charge the card on the same day each month.
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { money, toMinorString, type CurrencyCode, type Money } from "@uplifta/money";
import type { Actor, Donation, Restriction } from "./donations.ts";

const ITSELF: Actor = { type: "service", id: "donation-svc" };

/** A month is tried this many times, this many days apart. Then the gift lapses. */
export const ATTEMPTS = 3;
export const RETRY_DAYS = 3;

export interface MonthlyGift {
  id: string;
  donorSubject: string | null;
  amount: Money;
  restriction: Restriction;
  status: "active" | "lapsed" | "canceled";
  card: { brand: string; last4: string } | null;
  /** YYYY-MM-DD */
  startedOn: string;
  /** YYYY-MM-DD; null while a charge is under way, and after the last. */
  nextChargeOn: string | null;
  version: number;
}

interface Row {
  id: string;
  subject: string | null;
  amount: bigint;
  currency: CurrencyCode;
  restriction: Restriction;
  status: MonthlyGift["status"];
  card_brand: string | null;
  card_last4: string | null;
  started_on: string;
  charge_on: string | null;
  version: number;
}

const SELECT = `SELECT m.id, p.subject, m.amount, m.currency, m.restriction, m.status, m.card_brand,
    m.card_last4, m.started_on::text AS started_on, m.charge_on::text AS charge_on, m.version
  FROM monthly_gifts m JOIN donors p ON p.id = m.donor_id`;

const read = (row: Row): MonthlyGift => ({
  id: row.id,
  donorSubject: row.subject,
  amount: money(row.amount, row.currency),
  restriction: row.restriction,
  status: row.status,
  card:
    row.card_brand === null || row.card_last4 === null
      ? null
      : { brand: row.card_brand, last4: row.card_last4 },
  startedOn: row.started_on,
  nextChargeOn: row.charge_on,
  version: row.version,
});

async function load(db: Queryable, id: string, lock = false): Promise<MonthlyGift | undefined> {
  const { rows } = await db.query<Row>(
    `${SELECT} WHERE m.id = $1 ${lock ? "FOR UPDATE OF m" : ""}`,
    [id],
  );
  return rows[0] && read(rows[0]);
}

export async function monthlyGiftsOf(db: Queryable, subject: string): Promise<MonthlyGift[]> {
  const { rows } = await db.query<Row>(
    `${SELECT} WHERE p.subject = $1 ORDER BY m.created_at DESC LIMIT 200`,
    [subject],
  );
  return rows.map(read);
}

async function audit(
  db: Queryable,
  action: string,
  before: MonthlyGift | null,
  after: MonthlyGift,
  actor: Actor,
): Promise<void> {
  const record = ({ id, amount, restriction, status, nextChargeOn, version }: MonthlyGift) => ({
    id,
    amount,
    restriction,
    status,
    next_charge_on: nextChargeOn,
    version,
  });
  await recordAudit(db, {
    producer: "donation-svc",
    actor,
    action,
    target: { type: "monthly_gift", id: after.id },
    targetVersion: after.version,
    before: before && record(before),
    after: record(after),
  });
}

/** Applies `set` to an active gift, under its lock. Does nothing to one that has ended. */
async function change(
  db: Queryable,
  id: string,
  action: string,
  set: string,
  params: unknown[] = [],
  actor: Actor = ITSELF,
): Promise<boolean> {
  const before = await load(db, id, true);
  if (before?.status !== "active") return false;
  await db.query(`UPDATE monthly_gifts SET ${set}, version = version + 1 WHERE id = $1`, [
    id,
    ...params,
  ]);
  const after = await load(db, id);
  if (after === undefined) throw new Error(`monthly gift ${id} is gone`);
  await audit(db, action, before, after, actor);
  return true;
}

/**
 * The next day it is due: the day it started on, in the first month that is
 * still to come, or that month's last day if it is shorter. Months missed
 * altogether, as when this was not running, are not charged afterwards.
 */
const NEXT_PERIOD = `(
  SELECT min(due)::date FROM (
    SELECT started_on + make_interval(months => n) AS due
    FROM generate_series(1, 1 + 12 * (1 + extract(year FROM age(current_date, started_on))::int)) AS n
  ) AS months WHERE due > greatest(current_date, period))`;

/** The first gift is paid, and its card saved. */
export async function startMonthlyGift(
  db: Queryable,
  donation: Donation,
  card: { brand: string; last4: string; token: string },
): Promise<void> {
  const id = uuidV7();
  await db.query(
    `INSERT INTO monthly_gifts (id, donor_id, amount, currency, restriction, gateway, card_token,
                                card_brand, card_last4, started_on, period, receipt_email)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, current_date, current_date,
             (SELECT receipt_email FROM donations WHERE id = $10))`,
    [
      id,
      donation.donorId,
      toMinorString(donation.amount),
      donation.amount.currency,
      JSON.stringify(donation.restriction),
      donation.gateway,
      card.token,
      card.brand,
      card.last4,
      donation.id,
    ],
  );
  await db.query(
    `UPDATE monthly_gifts SET period = ${NEXT_PERIOD}, charge_on = ${NEXT_PERIOD} WHERE id = $1`,
    [id],
  );
  await db.query(
    `UPDATE donations SET monthly_gift_id = $2, period = current_date, check_after = NULL
     WHERE id = $1`,
    [donation.id, id],
  );
  const started = await load(db, id);
  if (started === undefined) throw new Error(`monthly gift ${id} is gone`);
  await audit(db, "monthly_gift.started", null, started, ITSELF);
}

export async function monthlyGiftPaid(db: Queryable, donation: Donation): Promise<void> {
  if (donation.monthlyGiftId === null) return;
  await change(
    db,
    donation.monthlyGiftId,
    "monthly_gift.collected",
    `period = ${NEXT_PERIOD}, charge_on = ${NEXT_PERIOD}, attempt = 1`,
  );
}

/** Cards fail for a day or two, so the month is tried again, but not for ever. */
export async function monthlyGiftUnpaid(db: Queryable, donation: Donation): Promise<void> {
  if (donation.monthlyGiftId === null) return;
  const { rows } = await db.query<{ attempt: number }>(
    "SELECT attempt FROM monthly_gifts WHERE id = $1 FOR UPDATE",
    [donation.monthlyGiftId],
  );
  if ((rows[0]?.attempt ?? 0) >= ATTEMPTS) {
    await change(
      db,
      donation.monthlyGiftId,
      "monthly_gift.lapsed",
      "status = 'lapsed', charge_on = NULL",
    );
  } else {
    await change(
      db,
      donation.monthlyGiftId,
      "monthly_gift.postponed",
      "attempt = attempt + 1, charge_on = current_date + $2::int",
      [RETRY_DAYS],
    );
  }
}

/** The donor stops. A charge already sent still goes through. */
export async function cancelMonthlyGift(
  pool: Pool,
  id: string,
  donor: Actor,
): Promise<MonthlyGift | undefined> {
  return withTransaction(pool, async (client) => {
    const gift = await load(client, id, true);
    if (gift?.donorSubject !== donor.id) return undefined;
    await change(
      client,
      id,
      "monthly_gift.canceled",
      "status = 'canceled', charge_on = NULL",
      [],
      donor,
    );
    return load(client, id);
  });
}

/**
 * Makes the donation for one gift that is due, and returns its id. The gift
 * is not due again until that donation has ended, and the database refuses a
 * second one for the same month.
 */
export async function nextDueDonation(pool: Pool): Promise<string | undefined> {
  return withTransaction(pool, async (client) => {
    // Each round takes one gift off the list of those due, so this ends.
    for (;;) {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM monthly_gifts WHERE status = 'active' AND charge_on <= current_date
       ORDER BY charge_on LIMIT 1 FOR UPDATE SKIP LOCKED`,
      );
      const giftId = rows[0]?.id;
      if (giftId === undefined) return undefined;
      const donationId = uuidV7();
      const { rowCount } = await client.query(
        `INSERT INTO donations (id, donor_id, amount, currency, schedule, restriction, gateway,
                              card_brand, card_last4, monthly_gift_id, period, receipt_email,
                              check_after)
       SELECT $2, donor_id, amount, currency, 'monthly', restriction, gateway,
              card_brand, card_last4, id, period, receipt_email,
              now() + interval '2 minutes'
       FROM monthly_gifts WHERE id = $1
       ON CONFLICT DO NOTHING`,
        [giftId, donationId],
      );
      if (rowCount === 0) {
        // This month has its payment already. Go on to the next, or this gift
        // would hold up everyone behind it.
        await change(
          client,
          giftId,
          "monthly_gift.already_collected",
          `period = ${NEXT_PERIOD}, charge_on = ${NEXT_PERIOD}, attempt = 1`,
        );
        continue;
      }
      await change(client, giftId, "monthly_gift.due", "charge_on = NULL");
      return donationId;
    }
  });
}
