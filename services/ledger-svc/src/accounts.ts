// Reading accounts: balances and statements.
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { fromMinor, money, type CurrencyCode, type Money } from "@uplifta/money";
import type { AccountSpec } from "./chart.ts";
import { LedgerError } from "./errors.ts";
import type { Side } from "./posting.ts";

export interface Account {
  code: string;
  type: AccountSpec["type"];
  /** The side that increases the account; balances are positive on it. */
  normalSide: Side;
  balances: Money[];
}

export async function getAccount(db: Queryable, code: string): Promise<Account> {
  const { rows } = await db.query<{
    type: AccountSpec["type"];
    normal_side: Side;
    currency: CurrencyCode;
    balance: bigint;
  }>(
    `SELECT a.type, a.normal_side, b.currency, b.balance
     FROM accounts a JOIN account_balances b ON b.account_code = a.code
     WHERE a.code = $1 ORDER BY b.currency`,
    [code],
  );
  const [first] = rows;
  if (first === undefined)
    throw new LedgerError("account_not_found", `There is no account ${code}.`);
  return {
    code,
    type: first.type,
    normalSide: first.normal_side,
    balances: rows.map((row) => money(row.balance, row.currency)),
  };
}

/** Every account with its balances, by code. */
export async function listAccounts(db: Queryable): Promise<Account[]> {
  const { rows } = await db.query<{
    code: string;
    type: AccountSpec["type"];
    normal_side: Side;
    currency: CurrencyCode;
    balance: bigint;
  }>(
    `SELECT a.code, a.type, a.normal_side, b.currency, b.balance
     FROM accounts a JOIN account_balances b ON b.account_code = a.code
     ORDER BY a.code, b.currency`,
  );
  const accounts = new Map<string, Account>();
  for (const { code, type, normal_side: normalSide, currency, balance } of rows) {
    const account = accounts.get(code) ?? { code, type, normalSide, balances: [] };
    account.balances.push(money(balance, currency));
    accounts.set(code, account);
  }
  return [...accounts.values()];
}

export interface StatementQuery {
  code: string;
  currency: CurrencyCode;
  /** From this moment on. Default: the beginning. */
  from?: Date | undefined;
  /** Up to but not including this moment. Default: now. */
  to?: Date | undefined;
  limit: number;
  /** The `nextCursor` of the page before. */
  cursor?: { entryId: string; lineNo: number } | undefined;
}

export interface StatementLine {
  entryId: string;
  lineNo: number;
  postedAt: Date;
  sourceType: string;
  sourceId: string;
  postingKind: string;
  side: Side;
  amount: Money;
  /** The account's balance after this line. */
  balance: Money;
}

export interface Statement {
  opening: Money;
  closing: Money;
  lines: StatementLine[];
  nextCursor: { entryId: string; lineNo: number } | null;
}

// Balances come from the lines, not the cache (LED-3). Sums are numeric, and
// read as text so they never become floats.
const LINES = `
  SELECT l.entry_id, l.line_no, e.posted_at, e.source_type, e.source_id, e.posting_kind,
         l.side, l.amount,
         sum(CASE WHEN l.side = a.normal_side THEN l.amount ELSE -l.amount END)
           OVER (ORDER BY e.posted_at, l.entry_id, l.line_no) AS balance
  FROM journal_lines l
  JOIN journal_entries e ON e.id = l.entry_id
  JOIN accounts a ON a.code = l.account_code
  WHERE l.account_code = $1 AND l.currency = $2 AND e.posted_at < coalesce($3::timestamptz, 'infinity')`;

/** One account's lines in order, with running balances. */
export async function getStatement(pool: Pool, query: StatementQuery): Promise<Statement> {
  const { code, currency, from, to, limit, cursor } = query;
  // One snapshot, so the balances and the lines agree.
  return withTransaction(
    pool,
    async (client) => {
      const account = await getAccount(client, code);
      if (!account.balances.some((balance) => balance.currency === currency)) {
        throw new LedgerError("account_not_found", `${code} is not open in ${currency}.`);
      }
      const balanceBefore = async (moment: Date | undefined) => {
        const { rows } = await client.query<{ total: string }>(
          `SELECT coalesce(sum(CASE WHEN l.side = a.normal_side THEN l.amount ELSE -l.amount END), 0)::text AS total
           FROM journal_lines l
           JOIN journal_entries e ON e.id = l.entry_id
           JOIN accounts a ON a.code = l.account_code
           WHERE l.account_code = $1 AND l.currency = $2 AND e.posted_at < coalesce($3::timestamptz, 'infinity')`,
          [code, currency, moment ?? null],
        );
        return fromMinor(rows[0]?.total ?? "0", currency);
      };
      const { rows } = await client.query<{
        entry_id: string;
        line_no: number;
        posted_at: Date;
        source_type: string;
        source_id: string;
        posting_kind: string;
        side: Side;
        amount: bigint;
        balance: string;
      }>(
        `SELECT entry_id, line_no, posted_at, source_type, source_id, posting_kind, side, amount,
                balance::text AS balance
         FROM (${LINES}) AS statement
         WHERE posted_at >= coalesce($4::timestamptz, '-infinity')
           AND ($5::uuid IS NULL OR (posted_at, entry_id, line_no) >
                ((SELECT posted_at FROM journal_entries WHERE id = $5), $5, $6::integer))
         ORDER BY statement.posted_at, statement.entry_id, statement.line_no
         LIMIT $7`,
        [
          code,
          currency,
          to ?? null,
          from ?? null,
          cursor?.entryId ?? null,
          cursor?.lineNo ?? null,
          limit + 1,
        ],
      );
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        opening: from === undefined ? money(0n, currency) : await balanceBefore(from),
        closing: await balanceBefore(to),
        lines: page.map((row) => ({
          entryId: row.entry_id,
          lineNo: row.line_no,
          postedAt: row.posted_at,
          sourceType: row.source_type,
          sourceId: row.source_id,
          postingKind: row.posting_kind,
          side: row.side,
          amount: money(row.amount, currency),
          balance: fromMinor(row.balance, currency),
        })),
        nextCursor:
          rows.length > limit && last !== undefined
            ? { entryId: last.entry_id, lineNo: last.line_no }
            : null,
      };
    },
    { isolation: "repeatable read", readOnly: true },
  );
}
