// Payout rules (spec §9.4): whom a batch must not pay for now. People in fraud
// cases, and those with too many signals of their own, come from cases.ts.
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool } from "@uplifta/db";
import { compare, money, toMinorString, type CurrencyCode, type Money } from "@uplifta/money";

import { suspects } from "./cases.ts";

export interface PayeeFacts {
  /** What this person would get. */
  amount: Money;
  /** When their payout number was replaced by another; null if it is their first. */
  numberChangedAt: Date | null;
  now: Date;
}
export interface PayoutRule {
  name: string;
  applies(facts: PayeeFacts): boolean;
}

/** After a change of number, the owner of the old one gets this long to speak up (§5.4). */
export const COOLING_OFF_DAYS = 7;

/** About 1,500 dollars, in minor units. More for one person is a slip, or worse. */
const MOST: Partial<Record<CurrencyCode, bigint>> = {
  KES: 20_000_000n,
  UGX: 6_000_000n,
  TZS: 400_000_000n,
  MWK: 260_000_000n,
  BWP: 2_200_000n,
};

export const PAYOUT_RULES: readonly PayoutRule[] = [
  {
    name: "number_changed",
    applies: ({ numberChangedAt, now }) =>
      numberChangedAt !== null &&
      now.getTime() - numberChangedAt.getTime() < COOLING_OFF_DAYS * 24 * 3_600_000,
  },
  {
    // A currency that nobody has put in the table is always too much.
    name: "unusual_amount",
    applies: ({ amount }) =>
      compare(amount, money(MOST[amount.currency] ?? 0n, amount.currency)) > 0,
  },
];

export interface PayoutQuestion {
  id: string;
  batchId: string;
  programmeId: string;
  /** Each gets this much. */
  amount: Money;
  payees: readonly { transferId: string; beneficiaryId: string; numberChangedAt: Date | null }[];
}
export interface Hold {
  transferId: string;
  rules: string[];
}

/** Decides once per question, and keeps whom it held back and why, with the audit record. */
export async function screenPayouts(pool: Pool, question: PayoutQuestion): Promise<Hold[]> {
  const { id, batchId, programmeId, amount, payees } = question;
  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO payout_screenings (id, batch_id, programme_id, amount, currency, payees)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [id, batchId, programmeId, toMinorString(amount), amount.currency, payees.length],
    );
    if (rowCount === 0) {
      const { rows } = await client.query<Hold>(
        `SELECT transfer_id AS "transferId", rules FROM payout_holds
          WHERE screening_id = $1 ORDER BY transfer_id`,
        [id],
      );
      return rows;
    }
    const now = new Date();
    const suspected = await suspects(
      client,
      programmeId,
      payees.map(({ beneficiaryId }) => beneficiaryId),
      now,
    );
    const held = payees.flatMap(({ transferId, beneficiaryId, numberChangedAt }) => {
      const rules = [
        ...PAYOUT_RULES.filter((rule) => rule.applies({ amount, numberChangedAt, now })).map(
          ({ name }) => name,
        ),
        ...(suspected.get(beneficiaryId) ?? []),
      ];
      return rules.length === 0 ? [] : [{ transferId, beneficiaryId, rules }];
    });
    for (const { transferId, beneficiaryId, rules } of held) {
      await client.query(
        `INSERT INTO payout_holds (screening_id, transfer_id, beneficiary_id, rules)
         VALUES ($1, $2, $3, $4)`,
        [id, transferId, beneficiaryId, rules],
      );
    }
    await recordAudit(client, {
      producer: "risk-svc",
      actor: { type: "service", id: "risk-svc" },
      action: "payout_batch.risk_decided",
      target: { type: "payout_batch", id: batchId },
      before: null,
      after: { id, batch_id: batchId, payees: payees.length, held },
      reason: held.length === 0 ? "No rule applied." : `Held back ${String(held.length)}.`,
    });
    return held
      .map(({ transferId, rules }) => ({ transferId, rules }))
      .sort((a, b) => (a.transferId < b.transferId ? -1 : 1));
  });
}
