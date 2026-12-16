import type { Rail } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";

/** The lifecycle of §9.1. */
export const STATUSES = [
  "censused",
  "enrolled",
  "verified",
  "eligible",
  "approved",
  "active",
  "graduated",
  "rejected",
  "on_hold",
  "flagged",
  "withdrawn",
] as const;
export type Status = (typeof STATUSES)[number];

export async function countByStatus(
  db: Queryable,
  programmeId: string,
): Promise<Partial<Record<Status, number>>> {
  const { rows } = await db.query<{ status: Status; count: number }>(
    `SELECT status, count(*)::integer AS count FROM beneficiaries
      WHERE programme_id = $1 GROUP BY status`,
    [programmeId],
  );
  return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
}

/**
 * Who a cycle pays: approved by now, and with somewhere to pay to. `active`
 * ones have been paid before. Everyone else in the programme waits.
 */
const PAYEES = `
  FROM programme_cycles c
  JOIN beneficiaries b ON b.programme_id = c.programme_id AND b.status IN ('approved', 'active')
  JOIN payout_instruments i ON i.beneficiary_id = b.id AND i.active
 WHERE c.id = $1`;

export interface Payee {
  beneficiaryId: string;
  language: string;
  instrumentId: string;
  rail: Rail;
  numberToken: string;
  bankCode: string | null;
  /** When this number replaced another; null if it is their first. */
  numberChangedAt: Date | null;
}

/** One page, in the order of their ids; `after` is the last id of the page before. */
export async function payees(
  db: Queryable,
  cycleId: string,
  after: string | undefined,
  limit: number,
): Promise<{ payees: Payee[]; next: string | null }> {
  const { rows } = await db.query<Payee>(
    `SELECT b.id AS "beneficiaryId", b.language, i.id AS "instrumentId", i.rail,
            i.number_token AS "numberToken", i.bank_code AS "bankCode",
            CASE WHEN EXISTS (SELECT FROM payout_instruments old
                               WHERE old.beneficiary_id = b.id AND NOT old.active)
              THEN i.created_at END AS "numberChangedAt"
     ${PAYEES} AND ($2::uuid IS NULL OR b.id > $2) ORDER BY b.id LIMIT $3`,
    [cycleId, after ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  return {
    payees: page,
    next: rows.length > limit ? (page.at(-1)?.beneficiaryId ?? null) : null,
  };
}

export async function countPayees(db: Queryable, cycleId: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT count(*)::integer AS count ${PAYEES}`,
    [cycleId],
  );
  return rows[0]?.count ?? 0;
}
