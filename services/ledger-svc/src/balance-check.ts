// The nightly check that the books are right (LED-3, §13).
import type { Queryable } from "@uplifta/db";

export interface BalanceMismatch {
  account: string;
  currency: string;
  /** The cached balance, in minor units. */
  cached: string;
  /** What the lines add up to. */
  actual: string;
}

export interface BalanceCheck {
  /** Cached balances that are not the sum of their lines. */
  mismatches: BalanceMismatch[];
  /**
   * Entries that do not balance. The database refuses them, so one here means
   * that its protection was bypassed.
   */
  unbalancedEntries: string[];
}

export interface GiftMismatch {
  /** A gift, or the unallocated_donations account that all gifts add up to. */
  what: string;
  cached: string;
  actual: string;
}

/**
 * What is left of each gift must be what its movements add up to, and all of
 * them together what unallocated_donations holds. Otherwise some gift's money
 * could be spent twice, or never.
 */
export async function checkGifts(db: Queryable): Promise<GiftMismatch[]> {
  const { rows } = await db.query<GiftMismatch>(
    `SELECT g.donation_id::text AS what, g.available || ' + ' || g.allocated AS cached,
            coalesce(m.available, 0) || ' + ' || coalesce(m.allocated, 0) AS actual
     FROM gifts g
     LEFT JOIN (
       SELECT donation_id, sum(change) AS available,
              coalesce(-sum(change) FILTER (WHERE allocation_id IS NOT NULL), 0) AS allocated
       FROM gift_movements GROUP BY donation_id) m USING (donation_id)
     WHERE g.available <> coalesce(m.available, 0) OR g.allocated <> coalesce(m.allocated, 0)
     UNION ALL
     SELECT b.account_code, coalesce(g.total, 0)::text, b.balance::text
     FROM account_balances b
     LEFT JOIN (SELECT currency, sum(available) AS total FROM gifts GROUP BY currency) g
       ON g.currency = b.currency
     WHERE b.account_code = 'unallocated_donations:' || b.currency
       AND b.balance <> coalesce(g.total, 0)
     ORDER BY 1`,
  );
  return rows;
}

/**
 * Adds every line up again. Each query sees one snapshot, and a posting
 * writes its lines and balances in one transaction, so postings may carry on
 * meanwhile without causing a false alarm.
 */
export async function checkBalances(db: Queryable): Promise<BalanceCheck> {
  const mismatches = await db.query<BalanceMismatch>(
    `SELECT b.account_code AS account, b.currency, b.balance::text AS cached,
            coalesce(t.total, 0)::text AS actual
     FROM account_balances b
     LEFT JOIN (
       SELECT l.account_code, l.currency,
              sum(CASE WHEN l.side = a.normal_side THEN l.amount ELSE -l.amount END) AS total
       FROM journal_lines l JOIN accounts a ON a.code = l.account_code
       GROUP BY l.account_code, l.currency) t
       ON t.account_code = b.account_code AND t.currency = b.currency
     WHERE b.balance <> coalesce(t.total, 0)
     ORDER BY b.account_code, b.currency`,
  );
  const unbalanced = await db.query<{ id: string }>(
    `SELECT entry_id AS id FROM journal_lines
     GROUP BY entry_id, currency
     HAVING sum(CASE side WHEN 'debit' THEN amount ELSE -amount END) <> 0
     UNION
     SELECT id FROM journal_entries e
     WHERE NOT EXISTS (SELECT FROM journal_lines l WHERE l.entry_id = e.id)
     ORDER BY id`,
  );
  return { mismatches: mismatches.rows, unbalancedEntries: unbalanced.rows.map((row) => row.id) };
}
