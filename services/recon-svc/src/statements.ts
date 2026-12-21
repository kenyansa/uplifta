// The rail's side: each day's statement, fetched once and kept as it came
// (§8.5). Simulated rails' statements come from the simulator; sandboxes'
// from payout-svc, which writes them from what the rails told it (D39).
import type { Rail } from "@uplifta/contracts";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { toMinorString } from "@uplifta/money";
import type { PayoutRail } from "@uplifta/rails";

export type Source = "rail-simulator" | "payout-svc";

/** Gets a day of a rail's statement, as text in the rail's own format. */
export type FetchStatement = (source: Source, rail: Rail, day: string) => Promise<string>;

export interface Statements {
  /** Only for reading statements: no rail is ever called. */
  parsers: ReadonlyMap<Rail, Pick<PayoutRail, "parseStatement" | "statementDay">>;
  /** The rails that are their provider's sandbox: PAYOUT_SANDBOXES. */
  sandboxes: ReadonlySet<Rail>;
  fetch: FetchStatement;
}

/**
 * Reads a day's statement, once: false if it had been read before. A
 * statement that cannot be read is not kept in part; it throws.
 */
export async function ingest(
  pool: Pool,
  { parsers, sandboxes, fetch }: Statements,
  rail: Rail,
  day: string,
): Promise<boolean> {
  const parser = parsers.get(rail);
  if (parser === undefined) throw new Error(`no statements for ${rail}`);
  const known = await pool.query("SELECT FROM statements WHERE rail = $1 AND day = $2", [
    rail,
    day,
  ]);
  if (known.rows.length > 0) return false;
  const source: Source = sandboxes.has(rail) ? "payout-svc" : "rail-simulator";
  const lines = parser.parseStatement(await fetch(source, rail, day));
  return withTransaction(pool, async (client) => {
    const id = uuidV7();
    const { rowCount } = await client.query(
      `INSERT INTO statements (id, rail, day, source, lines) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (rail, day) DO NOTHING`,
      [id, rail, day, source, lines.length],
    );
    if (rowCount === 0) return false;
    for (const [n, line] of lines.entries()) {
      await client.query(
        `INSERT INTO rail_statement_lines
           (statement_id, line_no, rail, rail_id, reference, amount, currency, at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          n + 1,
          rail,
          line.railId,
          line.reference,
          toMinorString(line.amount),
          line.amount.currency,
          line.at,
        ],
      );
    }
    return true;
  });
}
