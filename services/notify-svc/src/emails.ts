// Sends the emails that events call for. An event only notes that an email is
// due, in the same transaction as its inbox entry; sending comes after, so a
// mail server that is down delays emails and loses none.
import { uuidV7, type EventOf, type donationEvents } from "@uplifta/contracts";
import type { Pool, PoolClient } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { money, type CurrencyCode, type Money } from "@uplifta/money";
import { CLAIM_SECONDS, MAX_ATTEMPTS, waitAfter } from "./sending.ts";
import { receiptEmail, refundEmail, type Email, type Gift } from "./templates.ts";

/** Hands an email to the mail server. `id` stays the same when it is sent again. */
export type Send = (to: string, email: Email, id: string) => Promise<void>;
/** Asks donation-svc for a gift and where its receipt goes. */
export type FindReceipt = (donationId: string) => Promise<{ gift: Gift; email: string | null }>;

type DonationEvent = EventOf<(typeof donationEvents)["definitions"][number]>;

/** Notes the email an event calls for, if any. */
export async function noteEmail(client: PoolClient, event: DonationEvent): Promise<void> {
  let due: { kind: "receipt" | "refund"; about: string; amount: Money };
  if (event.type === "donation.succeeded") {
    due = { kind: "receipt", about: event.payload.donation_id, amount: event.payload.amount };
  } else if (event.type === "donation.refunded") {
    due = { kind: "refund", about: event.payload.refund_id, amount: event.payload.amount };
  } else return;
  await client.query(
    `INSERT INTO emails (id, kind, donation_id, about, amount, currency)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (kind, about) DO NOTHING`,
    [
      uuidV7(),
      due.kind,
      event.payload.donation_id,
      due.about,
      due.amount.amount,
      due.amount.currency,
    ],
  );
}

interface Row {
  id: string;
  kind: "receipt" | "refund";
  donation_id: string;
  amount: bigint;
  currency: CurrencyCode;
  attempts: number;
}

export interface Mailer {
  pool: Pool;
  logger: Logger;
  /** Where the website is, for links. */
  siteUrl: string;
  send: Send;
  findReceipt: FindReceipt;
}

/**
 * Sends one email that is due; false if none is. After a crash between sending
 * and noting it, the email goes out again under the same Message-ID: twice is
 * better than never, and mail programs show such a pair as one.
 */
export async function sendNext({
  pool,
  logger,
  siteUrl,
  send,
  findReceipt,
}: Mailer): Promise<boolean> {
  const { rows } = await pool.query<Row>(
    `UPDATE emails SET attempts = attempts + 1, due_at = now() + make_interval(secs => $1)
     WHERE id = (SELECT id FROM emails WHERE status = 'due' AND due_at <= now()
                 ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id, kind, donation_id, amount, currency, attempts`,
    [CLAIM_SECONDS],
  );
  const [row] = rows;
  if (row === undefined) return false;
  const about = { email_id: row.id, kind: row.kind, donation_id: row.donation_id };
  let status = "sent";
  try {
    const { gift, email } = await findReceipt(row.donation_id);
    if (email === null) status = "no_address";
    else {
      const content =
        row.kind === "receipt"
          ? receiptEmail(gift, siteUrl)
          : refundEmail(money(row.amount, row.currency), gift);
      await send(email, content, row.id);
    }
  } catch (error) {
    const last = row.attempts >= MAX_ATTEMPTS;
    logger[last ? "error" : "warn"]({ ...about, err: error }, "could not send an email");
    await pool.query(
      `UPDATE emails SET status = $2, due_at = now() + make_interval(secs => $3) WHERE id = $1`,
      [row.id, last ? "failed" : "due", waitAfter(row.attempts)],
    );
    return true;
  }
  await pool.query("UPDATE emails SET status = $2 WHERE id = $1", [row.id, status]);
  logger.info({ ...about, status }, "email settled");
  return true;
}
