// Settling exceptions (D37, D38): a case is taken from the queue by one person,
// who owns it. It is settled by an explanation, or by an adjustment that its
// owner proposes and another person approves. Every step is audited.
import { recordAudit } from "@uplifta/audit-client";
import { RAILS, ReconCaseChangedV1, createEvent, uuidV7, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import {
  DONOR_CURRENCIES,
  convert,
  fxRate,
  isPositive,
  money,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import type { CaseKind } from "./match.ts";
import { Refusal, type Ledger, type PostingLine, type Rate } from "./peers.ts";

export const CASE_STATUSES = ["open", "taken", "resolved"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export interface ReconCase {
  id: string;
  kind: CaseKind;
  rail: Rail;
  day: string;
  subject: string;
  transferId: string | null;
  reference: string | null;
  railId: string | null;
  amount: Money;
  expected: Money | null;
  detail: string;
  status: CaseStatus;
  owner: string | null;
  dueAt: Date;
  openedAt: Date;
  takenAt: Date | null;
  resolvedAt: Date | null;
  resolution: "explained" | "adjusted" | null;
  reason: string | null;
  version: number;
  adjustments: Adjustment[];
}

export interface Adjustment {
  id: string;
  direction: "loss" | "gain";
  amount: Money;
  reason: string;
  proposedBy: string;
  proposedAt: Date;
  status: "proposed" | "approved" | "rejected";
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionReason: string | null;
  entryId: string | null;
}

interface CaseRow {
  id: string;
  kind: CaseKind;
  rail: Rail;
  day: string;
  subject: string;
  transfer_id: string | null;
  reference: string | null;
  rail_id: string | null;
  amount: bigint;
  currency: CurrencyCode;
  expected: bigint | null;
  detail: string;
  status: CaseStatus;
  owner: string | null;
  due_at: Date;
  opened_at: Date;
  taken_at: Date | null;
  resolved_at: Date | null;
  resolution: "explained" | "adjusted" | null;
  reason: string | null;
  version: number;
}

interface AdjustmentRow {
  id: string;
  case_id: string;
  direction: "loss" | "gain";
  amount: bigint;
  currency: CurrencyCode;
  reason: string;
  proposed_by: string;
  proposed_at: Date;
  status: Adjustment["status"];
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  entry_id: string | null;
}

const CASE_COLUMNS = `id, kind, rail, to_char(day, 'YYYY-MM-DD') AS day, subject, transfer_id,
  reference, rail_id, amount, currency, expected, detail, status, owner, due_at, opened_at,
  taken_at, resolved_at, resolution, reason, version`;

const toAdjustment = (row: AdjustmentRow): Adjustment => ({
  id: row.id,
  direction: row.direction,
  amount: money(row.amount, row.currency),
  reason: row.reason,
  proposedBy: row.proposed_by,
  proposedAt: row.proposed_at,
  status: row.status,
  decidedBy: row.decided_by,
  decidedAt: row.decided_at,
  decisionReason: row.decision_reason,
  entryId: row.entry_id,
});

async function withAdjustments(db: Queryable, rows: readonly CaseRow[]): Promise<ReconCase[]> {
  const { rows: adjustments } = await db.query<AdjustmentRow>(
    "SELECT * FROM recon_adjustments WHERE case_id = ANY ($1::uuid[]) ORDER BY proposed_at",
    [rows.map(({ id }) => id)],
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    rail: row.rail,
    day: row.day,
    subject: row.subject,
    transferId: row.transfer_id,
    reference: row.reference,
    railId: row.rail_id,
    amount: money(row.amount, row.currency),
    expected: row.expected === null ? null : money(row.expected, row.currency),
    detail: row.detail,
    status: row.status,
    owner: row.owner,
    dueAt: row.due_at,
    openedAt: row.opened_at,
    takenAt: row.taken_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
    reason: row.reason,
    version: row.version,
    adjustments: adjustments.filter((one) => one.case_id === row.id).map(toAdjustment),
  }));
}

/** The queue: what is not settled first, soonest due first. */
export async function listCases(
  db: Queryable,
  filter: { status?: CaseStatus | "unresolved"; limit: number },
): Promise<ReconCase[]> {
  const { rows } = await db.query<CaseRow>(
    `SELECT ${CASE_COLUMNS} FROM recon_cases
      WHERE CASE $1::text WHEN 'unresolved' THEN status <> 'resolved'
                          ELSE $1::text IS NULL OR status = $1::text END
      ORDER BY status = 'resolved', due_at, id LIMIT $2`,
    [filter.status ?? null, filter.limit],
  );
  return withAdjustments(db, rows);
}

export async function caseById(db: Queryable, id: string): Promise<ReconCase> {
  const { rows } = await db.query<CaseRow>(
    `SELECT ${CASE_COLUMNS} FROM recon_cases WHERE id = $1`,
    [id],
  );
  const [found] = await withAdjustments(db, rows);
  if (found === undefined) throw new HttpProblem(404, "not_found");
  return found;
}

/** What the audit log keeps of a case: its state, never more. */
const audited = (c: ReconCase) => ({
  kind: c.kind,
  rail: c.rail,
  day: c.day,
  subject: c.subject,
  status: c.status,
  owner: c.owner,
  resolution: c.resolution,
});

/** Tells Insights (D45): the kind, rail, day, amount and status, nothing else. */
export async function announceCase(client: Queryable, found: ReconCase): Promise<void> {
  await enqueue(
    client,
    ReconCaseChangedV1,
    createEvent(ReconCaseChangedV1, {
      producer: "recon-svc",
      trace_id: eventTraceId(),
      aggregate_id: found.id,
      aggregate_version: found.version,
      payload: {
        case_id: found.id,
        kind: found.kind,
        rail: found.rail,
        day: found.day,
        amount: found.amount,
        status: found.status,
        due_at: found.dueAt.toISOString(),
        resolution: found.resolution,
      },
    }),
  );
}

const stale = () =>
  new HttpProblem(409, "case_changed", "The case changed since you saw it. Look at it again.");

/** Whoever takes it owns it; nobody else may. */
export async function takeCase(
  pool: Pool,
  id: string,
  by: string,
  version: number,
): Promise<ReconCase> {
  return withTransaction(pool, async (client) => {
    const before = await caseById(client, id);
    if (before.status !== "open") {
      throw new HttpProblem(409, "already_taken", "Somebody has taken this case already.");
    }
    const { rowCount } = await client.query(
      `UPDATE recon_cases SET status = 'taken', owner = $2, taken_at = now(), version = version + 1
        WHERE id = $1 AND status = 'open' AND version = $3`,
      [id, by, version],
    );
    if (rowCount === 0) throw stale();
    const after = await caseById(client, id);
    await recordAudit(client, {
      producer: "recon-svc",
      actor: { type: "user", id: by },
      action: "recon_case.taken",
      target: { type: "recon_case", id },
      targetVersion: after.version,
      before: audited(before),
      after: audited(after),
    });
    await announceCase(client, after);
    return after;
  });
}

function mustOwn(found: ReconCase, by: string): void {
  if (found.status !== "taken") {
    throw new HttpProblem(409, "not_taken", "Only a case that somebody has taken is settled.");
  }
  if (found.owner !== by)
    throw new HttpProblem(403, "not_your_case", "The case is somebody else's.");
}

/** Settled without money: the sides agree after all, or the difference is known. */
export async function explainCase(
  pool: Pool,
  id: string,
  by: string,
  input: { reason: string; version: number },
): Promise<ReconCase> {
  return withTransaction(pool, async (client) => {
    const before = await caseById(client, id);
    mustOwn(before, by);
    if (before.adjustments.some(({ status }) => status === "proposed")) {
      throw new HttpProblem(409, "adjustment_waiting", "An adjustment waits for approval.");
    }
    const { rowCount } = await client.query(
      `UPDATE recon_cases SET status = 'resolved', resolution = 'explained', reason = $2,
              resolved_at = now(), version = version + 1
        WHERE id = $1 AND status = 'taken' AND version = $3`,
      [id, input.reason, input.version],
    );
    if (rowCount === 0) throw stale();
    const after = await caseById(client, id);
    await recordAudit(client, {
      producer: "recon-svc",
      actor: { type: "user", id: by },
      action: "recon_case.explained",
      target: { type: "recon_case", id },
      targetVersion: after.version,
      before: audited(before),
      after: audited(after),
      reason: input.reason,
    });
    await announceCase(client, after);
    return after;
  });
}

/** Its owner, a finance maker, proposes money to move (D37). */
export async function proposeAdjustment(
  pool: Pool,
  caseId: string,
  by: string,
  input: { direction: "loss" | "gain"; amount: Money; reason: string; version: number },
): Promise<ReconCase> {
  return withTransaction(pool, async (client) => {
    const before = await caseById(client, caseId);
    mustOwn(before, by);
    if (before.version !== input.version) throw stale();
    if (input.amount.currency !== before.amount.currency || !isPositive(input.amount)) {
      throw new HttpProblem(
        422,
        "wrong_currency",
        `An adjustment of this case is in ${before.amount.currency}, above zero.`,
      );
    }
    const id = uuidV7();
    const { rowCount } = await client.query(
      `INSERT INTO recon_adjustments (id, case_id, direction, amount, currency, reason, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [
        id,
        caseId,
        input.direction,
        toMinorString(input.amount),
        input.amount.currency,
        input.reason,
        by,
      ],
    );
    if (rowCount === 0) {
      throw new HttpProblem(
        409,
        "adjustment_waiting",
        "An adjustment of this case exists already.",
      );
    }
    await client.query("UPDATE recon_cases SET version = version + 1 WHERE id = $1", [caseId]);
    await recordAudit(client, {
      producer: "recon-svc",
      actor: { type: "user", id: by },
      action: "recon_adjustment.proposed",
      target: { type: "recon_adjustment", id },
      before: null,
      after: {
        case_id: caseId,
        direction: input.direction,
        amount: toMinorString(input.amount),
        currency: input.amount.currency,
      },
      reason: input.reason,
    });
    return caseById(client, caseId);
  });
}

/** Funds in a payout currency come from the reserve in dollars, through fx_clearing. */
export const RESERVE_FALLBACK: CurrencyCode = "USD";
export const reserveCurrencyOf = (currency: CurrencyCode): CurrencyCode =>
  DONOR_CURRENCIES.includes(currency) ? currency : RESERVE_FALLBACK;

const line = (account: string, side: "debit" | "credit", amount: Money): PostingLine => ({
  account,
  side,
  amount: { amount_minor: toMinorString(amount), currency: amount.currency },
});

/**
 * The ledger's lines for an adjustment, between the rail's float and the
 * general reserve (D37). A loss: the float holds less than the books say, and
 * the reserve pays for it. A gain: more, and the reserve keeps it.
 */
export function adjustmentLines(
  rail: Rail,
  direction: "loss" | "gain",
  amount: Money,
  rate: Rate | null,
): PostingLine[] {
  const float = `rail_float:${rail}:${amount.currency}`;
  const out = direction === "loss" ? "credit" : "debit";
  const back = direction === "loss" ? "debit" : "credit";
  const reserve = reserveCurrencyOf(amount.currency);
  if (reserve === amount.currency) {
    return [line(`general_reserve:${reserve}`, back, amount), line(float, out, amount)];
  }
  if (rate?.from !== amount.currency || rate.to !== reserve) {
    throw new Error(`an adjustment in ${amount.currency} needs a rate to ${reserve}`);
  }
  const { converted } = convert(amount, fxRate({ ...rate, from: amount.currency, to: reserve }));
  if (!isPositive(converted)) {
    throw new HttpProblem(422, "too_small", `Worth less than the smallest unit of ${reserve}.`);
  }
  return [
    line(`general_reserve:${reserve}`, back, converted),
    line("fx_clearing", out, converted),
    line("fx_clearing", back, amount),
    line(float, out, amount),
  ];
}

/**
 * Another person, a finance approver, approves or rejects (D37). Approved,
 * the ledger posts it before anything here changes; asked again, it posts it
 * once. Rejected, the case stays with its owner.
 */
export async function decideAdjustment(
  pool: Pool,
  ledger: Ledger,
  id: string,
  by: string,
  input: { decision: "approve" | "reject"; reason: string },
): Promise<ReconCase> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<AdjustmentRow & { rail: Rail }>(
      `SELECT a.*, c.rail FROM recon_adjustments a JOIN recon_cases c ON c.id = a.case_id
        WHERE a.id = $1 FOR UPDATE OF a, c`,
      [id],
    );
    const found = rows[0];
    if (found === undefined) throw new HttpProblem(404, "not_found");
    if (found.status !== "proposed") {
      throw new HttpProblem(409, "already_decided", "This adjustment has been decided.");
    }
    if (found.proposed_by === by) {
      throw new HttpProblem(403, "same_person", "Somebody else must approve what you proposed.");
    }
    const before = await caseById(client, found.case_id);
    let entryId: string | null = null;
    if (input.decision === "approve") {
      const amount = money(found.amount, found.currency);
      const reserve = reserveCurrencyOf(amount.currency);
      const rate =
        reserve === amount.currency ? null : await ledger.latestRate(amount.currency, reserve);
      try {
        entryId = await ledger.post({
          sourceId: id,
          postingKind: `recon_${found.direction}`,
          fxRateId: rate?.id ?? null,
          lines: adjustmentLines(found.rail, found.direction, amount, rate),
        });
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        throw new HttpProblem(409, "ledger_refused", `The ledger refused it: ${error.code}.`);
      }
    }
    await client.query(
      `UPDATE recon_adjustments SET status = $2, decided_by = $3, decided_at = now(),
              decision_reason = $4, entry_id = $5
        WHERE id = $1 AND status = 'proposed'`,
      [id, input.decision === "approve" ? "approved" : "rejected", by, input.reason, entryId],
    );
    if (entryId !== null) {
      await client.query(
        `UPDATE recon_cases SET status = 'resolved', resolution = 'adjusted', reason = $2,
                resolved_at = now(), version = version + 1
          WHERE id = $1`,
        [found.case_id, found.reason],
      );
    } else {
      await client.query("UPDATE recon_cases SET version = version + 1 WHERE id = $1", [
        found.case_id,
      ]);
    }
    const after = await caseById(client, found.case_id);
    await recordAudit(client, {
      producer: "recon-svc",
      actor: { type: "user", id: by },
      action:
        input.decision === "approve" ? "recon_adjustment.approved" : "recon_adjustment.rejected",
      target: { type: "recon_adjustment", id },
      before: { status: "proposed" },
      after: { status: input.decision === "approve" ? "approved" : "rejected", entry_id: entryId },
      reason: input.reason,
    });
    if (entryId !== null) {
      await recordAudit(client, {
        producer: "recon-svc",
        actor: { type: "user", id: by },
        action: "recon_case.adjusted",
        target: { type: "recon_case", id: found.case_id },
        targetVersion: after.version,
        before: audited(before),
        after: audited(after),
        reason: found.reason,
      });
      await announceCase(client, after);
    }
    return after;
  });
}

/** Match rate, what is open by age, and what is at risk (§8.5). */
export async function report(db: Queryable, since: string) {
  const matches = await db.query<{ rail: Rail; days: number; items: number; matched: number }>(
    `SELECT rail, count(*)::int AS days, sum(items)::int AS items, sum(matched)::int AS matched
       FROM day_matches WHERE day >= $1 GROUP BY rail ORDER BY rail`,
    [since],
  );
  const ages = await db.query<{ age: string; kind: CaseKind; count: number; overdue: number }>(
    `SELECT CASE WHEN now() - opened_at < interval '1 day' THEN 'under_1_day'
                 WHEN now() - opened_at < interval '3 days' THEN '1_to_3_days'
                 ELSE 'over_3_days' END AS age,
            kind, count(*)::int AS count, count(*) FILTER (WHERE due_at < now())::int AS overdue
       FROM recon_cases WHERE status <> 'resolved' GROUP BY age, kind ORDER BY age, kind`,
  );
  const risk = await db.query<{ currency: CurrencyCode; amount: bigint }>(
    `SELECT currency, sum(amount)::bigint AS amount FROM recon_cases
      WHERE status <> 'resolved' GROUP BY currency ORDER BY currency`,
  );
  return {
    since,
    rails: matches.rows,
    open: ages.rows,
    atRisk: risk.rows.map((row) => money(row.amount, row.currency)),
  };
}

export const isRail = (name: string): name is Rail => Object.hasOwn(RAILS, name);
