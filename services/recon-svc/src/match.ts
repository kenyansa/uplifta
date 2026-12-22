// The 3-way match (§8.5): each line of a rail's statement against our record
// of the payment and the ledger's entry for it, and each payment of the day
// against the statement. What does not agree opens a case (D38).
import { recordAudit } from "@uplifta/audit-client";
import { ReconRunCompletedV1, createEvent, uuidV7, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import { enqueue } from "@uplifta/outbox";
import { announceCase, caseById } from "./cases.ts";
import { addWorkingDays } from "./working-days.ts";

export const CASE_KINDS = [
  "missing_on_rail",
  "missing_in_ledger",
  "amount_mismatch",
  "duplicate_on_rail",
  "status_mismatch",
] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

/** Where money may be lost: one working day. The others: three (D38). */
export const DUE_IN_WORKING_DAYS: Record<CaseKind, number> = {
  duplicate_on_rail: 1,
  amount_mismatch: 1,
  missing_on_rail: 3,
  missing_in_ledger: 3,
  status_mismatch: 3,
};

/**
 * A payment confirmed in the day's last hour may be on the next day's
 * statement: the day's payments are those confirmed in this hour before it.
 */
const LATE_MS = 3_600_000;

interface Found {
  kind: CaseKind;
  subject: string;
  transferId: string | null;
  reference: string | null;
  railId: string | null;
  amount: bigint;
  currency: string;
  expected: bigint | null;
  detail: string;
}

export interface DayMatch {
  rail: Rail;
  day: string;
  items: number;
  matched: number;
  exceptions: number;
  opened: number;
}

interface LineRow {
  rail_id: string;
  reference: string;
  amount: bigint;
  currency: string;
  attempt_id: string | null;
  transfer_id: string | null;
  attempt_status: string | null;
  ordered: bigint | null;
  ordered_currency: string | null;
  closing: "paid" | "released" | null;
  booked: bigint | null;
  booked_currency: string | null;
}

/** What is wrong with one line, if anything; duplicates are found apart. */
function checkLine(line: LineRow): Found | undefined {
  const about = {
    transferId: line.transfer_id,
    reference: line.reference,
    railId: line.rail_id,
    amount: line.amount,
    currency: line.currency,
    expected: null,
  };
  const found = (kind: CaseKind, detail: string, expected: bigint | null = null): Found => ({
    ...about,
    kind,
    subject: line.reference,
    expected,
    detail,
  });
  if (line.attempt_id === null) {
    return {
      ...found("missing_in_ledger", "The rail paid with a reference we have no payment for."),
      subject: `rail:${line.rail_id}`,
    };
  }
  if (line.attempt_status !== "confirmed") {
    return found(
      "status_mismatch",
      `The rail paid it; our record says the attempt is ${line.attempt_status ?? "unknown"}.`,
    );
  }
  if (line.ordered !== line.amount || line.ordered_currency !== line.currency) {
    return found("amount_mismatch", "The rail paid another amount than we ordered.", line.ordered);
  }
  if (line.closing === null) {
    return found("missing_in_ledger", "The rail paid it; the ledger has not booked it.");
  }
  if (line.closing === "released") {
    return found("status_mismatch", "The rail paid it; the ledger gave the money back.");
  }
  if (line.booked !== line.amount || line.booked_currency !== line.currency) {
    return found(
      "amount_mismatch",
      "The ledger booked another amount than the rail paid.",
      line.booked,
    );
  }
  return undefined;
}

async function open(
  client: PoolClient,
  rail: Rail,
  day: string,
  found: readonly Found[],
): Promise<number> {
  let opened = 0;
  for (const one of found) {
    const id = uuidV7();
    const due = addWorkingDays(new Date(), DUE_IN_WORKING_DAYS[one.kind]);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO recon_cases (id, kind, rail, day, subject, transfer_id, reference, rail_id,
                                amount, currency, expected, detail, due_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (kind, rail, subject) DO NOTHING RETURNING id`,
      [
        id,
        one.kind,
        rail,
        day,
        one.subject,
        one.transferId,
        one.reference,
        one.railId,
        one.amount,
        one.currency,
        one.expected,
        one.detail,
        due,
      ],
    );
    if (rows.length === 0) continue;
    opened++;
    await recordAudit(client, {
      producer: "recon-svc",
      actor: { type: "system", id: "recon-svc" },
      action: "recon_case.opened",
      target: { type: "recon_case", id },
      targetVersion: 1,
      before: null,
      after: { kind: one.kind, rail, day, subject: one.subject, due_at: due.toISOString() },
    });
    await announceCase(client, await caseById(client, id));
  }
  return opened;
}

/**
 * Matches a day of a rail, once its statement is in: again and again, if need
 * be. A case once opened stays, for a person to settle, even if the sides
 * later agree. Undefined if the day's statement has not been read.
 */
export async function matchDay(
  pool: Pool,
  rail: Rail,
  day: string,
  dayBounds: [from: Date, to: Date],
): Promise<DayMatch | undefined> {
  const [from, to] = dayBounds;
  return withTransaction(pool, async (client) => {
    const statement = await client.query<{ id: string }>(
      "SELECT id FROM statements WHERE rail = $1 AND day = $2",
      [rail, day],
    );
    const statementId = statement.rows[0]?.id;
    if (statementId === undefined) return undefined;

    const { rows: lines } = await client.query<LineRow>(
      `SELECT l.rail_id, l.reference, l.amount, l.currency, a.attempt_id, a.transfer_id,
              a.status AS attempt_status, p.amount AS ordered, p.currency AS ordered_currency,
              c.kind AS closing, c.amount AS booked, c.currency AS booked_currency
         FROM rail_statement_lines l
         LEFT JOIN payment_attempts a ON a.reference::text = lower(l.reference)
         LEFT JOIN payments p ON p.transfer_id = a.transfer_id
         LEFT JOIN ledger_closings c ON c.attempt_id = a.attempt_id
        WHERE l.statement_id = $1
        ORDER BY l.line_no`,
      [statementId],
    );

    // Paid twice: two rail ids for one reference, or two attempts of one
    // payment, on any of the rail's statements.
    const twice = await client.query<{
      subject: string;
      transfer_id: string | null;
      reference: string | null;
      amount: bigint;
      currency: string;
      ids: string[];
    }>(
      `WITH mine AS (
         SELECT DISTINCT lower(reference) AS reference FROM rail_statement_lines
          WHERE statement_id = $1
       ), lines AS (
         SELECT l.rail_id, lower(l.reference) AS reference, l.amount, l.currency, a.transfer_id
           FROM rail_statement_lines l
           LEFT JOIN payment_attempts a ON a.reference::text = lower(l.reference)
          WHERE l.rail = $2
       )
       SELECT reference AS subject, max(transfer_id::text)::uuid AS transfer_id, reference,
              max(amount) AS amount, max(currency) AS currency,
              array_agg(DISTINCT rail_id ORDER BY rail_id) AS ids
         FROM lines WHERE reference IN (SELECT reference FROM mine)
        GROUP BY reference HAVING count(DISTINCT rail_id) > 1
       UNION ALL
       SELECT 'transfer:' || transfer_id, transfer_id, NULL, max(amount), max(currency),
              array_agg(DISTINCT rail_id ORDER BY rail_id)
         FROM lines
        WHERE transfer_id IN (SELECT a.transfer_id FROM payment_attempts a
                               WHERE a.reference::text IN (SELECT reference FROM mine))
        GROUP BY transfer_id HAVING count(DISTINCT reference) > 1`,
      [statementId, rail],
    );
    const duplicates: Found[] = twice.rows.map((row) => ({
      kind: "duplicate_on_rail",
      subject: row.subject,
      transferId: row.transfer_id,
      reference: row.reference,
      railId: row.ids.join(" "),
      amount: row.amount,
      currency: row.currency,
      expected: null,
      detail:
        row.reference === null
          ? `The rail paid two attempts of one payment: ${row.ids.join(", ")}.`
          : `The rail paid one reference ${String(row.ids.length)} times: ${row.ids.join(", ")}.`,
    }));
    const doubled = new Set(
      duplicates.flatMap(({ railId }) => (railId === null ? [] : railId.split(" "))),
    );

    const wrong: Found[] = [];
    let matched = 0;
    for (const line of lines) {
      const found = checkLine(line);
      if (found !== undefined) wrong.push(found);
      else if (!doubled.has(line.rail_id)) matched++;
    }

    // Paid, by our record or the ledger's, and on none of the rail's statements.
    const missing = await client.query<{
      transfer_id: string;
      reference: string;
      amount: bigint;
      currency: string;
      why: string;
    }>(
      `SELECT a.transfer_id, a.reference::text AS reference, p.amount, p.currency,
              CASE WHEN a.confirmed_at IS NULL THEN 'ledger' ELSE 'ours' END AS why
         FROM payment_attempts a
         JOIN payments p ON p.transfer_id = a.transfer_id
         LEFT JOIN ledger_closings c ON c.attempt_id = a.attempt_id AND c.kind = 'paid'
        WHERE p.rail = $1
          AND (a.confirmed_at >= $2 AND a.confirmed_at < $3
               OR c.posted_at >= $2 AND c.posted_at < $3 AND a.confirmed_at IS NULL)
          AND NOT EXISTS (SELECT FROM rail_statement_lines l
                           WHERE l.rail = $1 AND lower(l.reference) = a.reference::text)`,
      [rail, new Date(from.getTime() - LATE_MS), new Date(to.getTime() - LATE_MS)],
    );
    const absent: Found[] = missing.rows.map((row) => ({
      kind: "missing_on_rail",
      subject: row.reference,
      transferId: row.transfer_id,
      reference: row.reference,
      railId: null,
      amount: row.amount,
      currency: row.currency,
      expected: null,
      detail:
        row.why === "ours"
          ? "We have it as paid; the rail's statement does not."
          : "The ledger booked it as paid; neither the rail nor our record does.",
    }));

    const found = [...duplicates, ...wrong, ...absent];
    const opened = await open(client, rail, day, found);
    const result = {
      rail,
      day,
      items: lines.length + absent.length,
      matched,
      exceptions: found.length,
    };
    const { rows } = await client.query<{ matchedAt: Date }>(
      `INSERT INTO day_matches (rail, day, items, matched, exceptions)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (rail, day) DO UPDATE SET items = EXCLUDED.items, matched = EXCLUDED.matched,
         exceptions = EXCLUDED.exceptions, matched_at = now()
       RETURNING matched_at AS "matchedAt"`,
      [rail, day, result.items, result.matched, result.exceptions],
    );
    // Insights' match rate (D45): matched again, the later run replaces the
    // earlier, so its version is when it was matched.
    const matchedAt = rows[0]?.matchedAt ?? new Date();
    await enqueue(
      client,
      ReconRunCompletedV1,
      createEvent(ReconRunCompletedV1, {
        producer: "recon-svc",
        trace_id: eventTraceId(),
        aggregate_id: `${rail}:${day}`,
        aggregate_version: matchedAt.getTime(),
        payload: { ...result, matched_at: matchedAt.toISOString() },
      }),
    );
    return { ...result, opened };
  });
}
