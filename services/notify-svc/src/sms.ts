// Tells beneficiaries that their money has arrived (EGR-6), in their language.
// An event only notes that a message is due. The phone number is asked for
// when it is sent, and is never stored or logged here (§5.5).
import {
  uuidV7,
  type EventOf,
  type PayoutTransferChangedV2,
  type PayoutTransferChangedV3,
} from "@uplifta/contracts";
import type { Pool, PoolClient } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { money, type CurrencyCode } from "@uplifta/money";
import { CLAIM_SECONDS, MAX_ATTEMPTS, waitAfter } from "./sending.ts";
import { paidSms } from "./sms-templates.ts";

/** The provider will never take this message: the number is wrong, or wants none. */
export class SmsRefused extends Error {
  constructor(why: string) {
    super(`the SMS was refused: ${why}`);
    this.name = "SmsRefused";
  }
}

/**
 * Hands a text to the provider and returns what it calls it. Throws SmsRefused
 * for a definite no, anything else if it may work later. Errors never quote
 * the number or the text.
 */
export type SendSms = (phone: string, text: string, id: string) => Promise<string>;

export interface People {
  /** How to write to a beneficiary. A null token: they have no phone we know of. */
  contact(beneficiaryId: string): Promise<{ language: string; phoneToken: string | null }>;
  /** The number behind a token. Audited there, with what it is for. */
  openPhone(token: string, reason: string): Promise<string>;
}

/** As soon as the rail says that it arrived, not when it is in our books. */
export async function noteSms(
  client: PoolClient,
  { payload }: EventOf<typeof PayoutTransferChangedV2 | typeof PayoutTransferChangedV3>,
): Promise<void> {
  if (payload.status !== "confirmed") return;
  await client.query(
    `INSERT INTO sms (id, transfer_id, beneficiary_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (transfer_id) DO NOTHING`,
    [
      uuidV7(),
      payload.transfer_id,
      payload.beneficiary_id,
      payload.amount.amount,
      payload.amount.currency,
    ],
  );
}

interface Row {
  id: string;
  transfer_id: string;
  beneficiary_id: string;
  amount: bigint;
  currency: CurrencyCode;
  attempts: number;
}

export interface Texter {
  pool: Pool;
  logger: Logger;
  send: SendSms;
  people: People;
  /** Where beneficiaries report a problem: the USSD code (§8 EGR-6, §9.2 KYB-7). */
  ussdCode: string;
}

/**
 * Sends one message that is due; false if none is. Providers take the same
 * message twice, so after a lost answer it may arrive twice: better than
 * never, and its reference shows that it is about the same payment.
 */
export async function sendNextSms({
  pool,
  logger,
  send,
  people,
  ussdCode,
}: Texter): Promise<boolean> {
  const { rows } = await pool.query<Row>(
    `UPDATE sms SET attempts = attempts + 1, due_at = now() + make_interval(secs => $1)
     WHERE id = (SELECT id FROM sms WHERE status = 'due' AND due_at <= now()
                 ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id, transfer_id, beneficiary_id, amount, currency, attempts`,
    [CLAIM_SECONDS],
  );
  const [row] = rows;
  if (row === undefined) return false;
  const about = { sms_id: row.id, transfer_id: row.transfer_id };
  let status = "sent";
  let providerId: string | null = null;
  try {
    const { language, phoneToken } = await people.contact(row.beneficiary_id);
    if (phoneToken === null) status = "no_phone";
    else {
      const phone = await people.openPhone(phoneToken, `SMS about payout ${row.transfer_id}`);
      const text = paidSms(language, {
        amount: money(row.amount, row.currency),
        transferId: row.transfer_id,
        ussdCode,
      });
      providerId = await send(phone, text, row.id);
    }
  } catch (error) {
    if (error instanceof SmsRefused) {
      logger.error({ ...about, err: error }, "a beneficiary cannot be told of their money");
      status = "refused";
    } else {
      const last = row.attempts >= MAX_ATTEMPTS;
      logger[last ? "error" : "warn"]({ ...about, err: error }, "could not send an SMS");
      await pool.query(
        `UPDATE sms SET status = $2, due_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [row.id, last ? "failed" : "due", waitAfter(row.attempts)],
      );
      return true;
    }
  }
  await pool.query("UPDATE sms SET status = $2, provider_id = $3 WHERE id = $1", [
    row.id,
    status,
    providerId,
  ]);
  logger.info({ ...about, status }, "SMS settled");
  return true;
}
