// Fraud cases (spec §9.4): opened by signals, decided by people. A case stops
// payments only to those whom its signals point to, not to everybody whom an
// officer has enrolled.
import { recordAudit } from "@uplifta/audit-client";
import {
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  PhotoCheckedV1,
  PayoutNumberRegisteredV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  BeneficiaryChangedV1,
  RiskCaseChangedV1,
  createEvent,
  createRegistry,
  uuidV7,
  type EventOf,
  type PayoutCountry,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import { fromMinor, toMinorString, type CurrencyCode, type Money } from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import {
  USUAL,
  WINDOW_DAYS,
  officerSignals,
  payeeSignals,
  scoreOf,
  type EnrolledPerson,
  type PayeeSignals,
  type Signal,
} from "./signals.ts";

/** What this is built from. Both topics hold more than is needed here. */
export const riskEvents = createRegistry([
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  PhotoCheckedV1,
  PayoutNumberRegisteredV1,
  BeneficiaryChangedV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
]);
type RiskEvent = EventOf<(typeof riskEvents)["definitions"][number]>;

export interface Thresholds {
  caseFrom: number;
  holdFrom: number;
  version: number;
}
export async function thresholdsOf(db: Queryable, programmeId: string): Promise<Thresholds> {
  const { rows } = await db.query<Thresholds>(
    `SELECT case_from AS "caseFrom", hold_from AS "holdFrom", version
       FROM risk_thresholds WHERE programme_id = $1`,
    [programmeId],
  );
  return rows[0] ?? { ...USUAL, version: 0 };
}

/** The country of a programme, once somebody was enrolled in it. */
export async function countryOf(db: Queryable, programmeId: string): Promise<PayoutCountry> {
  const { rows } = await db.query<{ country: PayoutCountry }>(
    "SELECT country FROM enrollments WHERE programme_id = $1 LIMIT 1",
    [programmeId],
  );
  if (rows[0] === undefined) throw new HttpProblem(404, "programme_not_found");
  return rows[0].country;
}

export async function changeThresholds(
  pool: Pool,
  programmeId: string,
  wanted: Thresholds,
  { by, reason }: { by: string; reason: string },
): Promise<Thresholds> {
  return withTransaction(pool, async (client) => {
    const before = await thresholdsOf(client, programmeId);
    const { rowCount } = await client.query(
      `INSERT INTO risk_thresholds AS t (programme_id, case_from, hold_from, version, changed_by)
       SELECT $1, $2, $3, 1, $4 WHERE $5 = 0 OR EXISTS (
         SELECT FROM risk_thresholds WHERE programme_id = $1)
       ON CONFLICT (programme_id) DO UPDATE SET case_from = $2, hold_from = $3,
         version = t.version + 1, changed_by = $4, changed_at = now() WHERE t.version = $5`,
      [programmeId, wanted.caseFrom, wanted.holdFrom, by, wanted.version],
    );
    if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
    const after = await thresholdsOf(client, programmeId);
    await recordAudit(client, {
      producer: "risk-svc",
      actor: { type: "user", id: by },
      action: "risk_thresholds.changed",
      target: { type: "programme", id: programmeId },
      before,
      after,
      reason,
    });
    return after;
  });
}

interface Subject {
  programmeId: string;
  country: PayoutCountry;
  type: "officer" | "beneficiary";
  id: string;
}

/** Adds signals to the subject's case, or opens one. Call it under the subject's lock. */
async function raise(
  client: Queryable,
  subject: Subject,
  signals: readonly Signal[],
): Promise<void> {
  const { programmeId, country, type, id } = subject;
  const { rows } = await client.query<{ id: string; created: boolean }>(
    `INSERT INTO fraud_cases (id, programme_id, country, subject_type, subject_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (programme_id, subject_type, subject_id) WHERE status <> 'closed'
       DO UPDATE SET subject_id = excluded.subject_id
     RETURNING id, id = $1 AS created`,
    [uuidV7(), programmeId, country, type, id],
  );
  const [found] = rows;
  if (found === undefined) throw new Error("a fraud case was neither made nor found");
  for (const { name, score, people } of signals) {
    await client.query(
      `INSERT INTO fraud_case_signals (case_id, signal, score, people) VALUES ($1, $2, $3, $4)
       ON CONFLICT (case_id, signal) DO UPDATE SET people = excluded.people
         WHERE fraud_case_signals.people < excluded.people`,
      [found.id, name, score, people.length],
    );
    await client.query(
      `INSERT INTO fraud_case_people (case_id, beneficiary_id)
       SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
      [found.id, people],
    );
  }
  if (!found.created) return;
  await recordAudit(client, {
    producer: "risk-svc",
    actor: { type: "service", id: "risk-svc" },
    action: "fraud_case.opened",
    target: { type: "fraud_case", id: found.id },
    targetVersion: 1,
    before: null,
    after: { id: found.id, programme_id: programmeId, subject_type: type, subject_id: id },
    reason: signals.map(({ name }) => name).join(", "),
  });
  await announce(client, await caseById(client, found.id));
}

const lock = (client: Queryable, { programmeId, type, id }: Omit<Subject, "country">) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `fraud:${programmeId}:${type}:${id}`,
  ]);

/** When the last case about them was closed. What was known by then is settled. */
async function settledAt(client: Queryable, { programmeId, type, id }: Omit<Subject, "country">) {
  const { rows } = await client.query<{ at: Date | null }>(
    `SELECT max(closed_at) AS at FROM fraud_cases
      WHERE programme_id = $1 AND subject_type = $2 AND subject_id = $3`,
    [programmeId, type, id],
  );
  return rows[0]?.at ?? new Date(0);
}

/** Looks at an officer again: after each enrollment, and each number of their people. */
async function lookAtOfficer(client: Queryable, beneficiaryId: string): Promise<void> {
  const { rows } = await client.query<{
    programmeId: string;
    country: PayoutCountry;
    officer: string;
  }>(
    `SELECT programme_id AS "programmeId", country, officer_id AS officer
       FROM enrollments WHERE beneficiary_id = $1`,
    [beneficiaryId],
  );
  const [of] = rows;
  if (of === undefined) return;
  const subject: Subject = {
    programmeId: of.programmeId,
    country: of.country,
    type: "officer",
    id: of.officer,
  };
  await lock(client, subject);
  const people = await client.query<EnrolledPerson>(
    `SELECT e.beneficiary_id AS id, e.country, e.enrolled_at AS "enrolledAt",
            e.recorded_at AS "recordedAt", e.same_point AS "samePoint",
            coalesce(ph.same_photo, '{}') AS "samePhoto", n.agent_id AS "agentId",
            coalesce(n.shared_with, '{}') AS "sharedWith"
       FROM enrollments e LEFT JOIN LATERAL (
         SELECT agent_id, shared_with FROM payout_numbers
          WHERE beneficiary_id = e.beneficiary_id ORDER BY registered_at DESC LIMIT 1) n ON true
       LEFT JOIN photos ph ON ph.beneficiary_id = e.beneficiary_id
      WHERE e.programme_id = $1 AND e.officer_id = $2 AND e.enrolled_at > $3
        AND e.enrolled_at > now() - make_interval(days => $4)`,
    [subject.programmeId, subject.id, await settledAt(client, subject), WINDOW_DAYS],
  );
  const signals = officerSignals(people.rows);
  const { caseFrom } = await thresholdsOf(client, subject.programmeId);
  if (signals.length > 0 && scoreOf(signals) >= caseFrom) await raise(client, subject, signals);
}

/** Takes in what the registry and the payouts tell. */
export async function noteSignal(client: Queryable, event: RiskEvent): Promise<void> {
  switch (event.type) {
    case "registry.beneficiary_enrolled": {
      const of = event.payload;
      // Looked at again after a correction: what is noticed now counts.
      await client.query(
        `INSERT INTO enrollments (beneficiary_id, programme_id, country, officer_id, enrolled_at,
                                  outside_area, same_point, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (beneficiary_id) DO UPDATE
           SET outside_area = EXCLUDED.outside_area, same_point = EXCLUDED.same_point,
               recorded_at = coalesce(EXCLUDED.recorded_at, enrollments.recorded_at)`,
        [
          of.beneficiary_id,
          of.programme_id,
          of.country,
          of.officer_id,
          of.enrolled_at,
          of.outside_area,
          of.same_point,
          "recorded_at" in of ? of.recorded_at : null,
        ],
      );
      return lookAtOfficer(client, of.beneficiary_id);
    }
    case "registry.photo_checked": {
      const of = event.payload;
      // Both ways: whoever was photographed first did not know yet.
      for (const [who, same] of [
        [of.beneficiary_id, of.same_photo],
        ...of.same_photo.map((other) => [other, [of.beneficiary_id]] as const),
      ] as const) {
        await client.query(
          `INSERT INTO photos (beneficiary_id, same_photo, checked_at) VALUES ($1, $2, $3)
           ON CONFLICT (beneficiary_id) DO UPDATE
             SET same_photo = ARRAY(SELECT DISTINCT unnest(photos.same_photo || EXCLUDED.same_photo)
                                     ORDER BY 1),
                 checked_at = greatest(photos.checked_at, EXCLUDED.checked_at)`,
          [who, same, of.checked_at],
        );
        await lookAtOfficer(client, who);
      }
      return;
    }
    case "registry.payout_number_registered": {
      const of = event.payload;
      await client.query(
        `INSERT INTO payout_numbers (instrument_id, beneficiary_id, programme_id, agent_id,
                                     name_score, sim_swapped_at, shared_with, registered_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [
          of.instrument_id,
          of.beneficiary_id,
          of.programme_id,
          of.agent_id,
          of.name_score,
          of.sim_swapped_at,
          of.shared_with,
          of.registered_at,
        ],
      );
      return lookAtOfficer(client, of.beneficiary_id);
    }
    case "payout.transfer_changed": {
      const { payload } = event;
      // Only once the ledger has it is it money that went out.
      if (payload.status !== "booked") return;
      await client.query(
        `INSERT INTO payments (transfer_id, beneficiary_id, programme_id, country, amount,
                               currency, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [
          payload.transfer_id,
          payload.beneficiary_id,
          payload.programme_id,
          payload.country,
          toMinorString(payload.amount),
          payload.amount.currency,
          event.occurred_at,
        ],
      );
      return;
    }
    case "registry.beneficiary_changed":
      return;
  }
}

/**
 * Whom not to pay: people in a live case or found to be fraud, and those whose
 * own signals are too many. The latter get a case, so that somebody looks.
 */
export async function suspects(
  client: Queryable,
  programmeId: string,
  ids: readonly string[],
  now: Date,
): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  const { rows: inCases } = await client.query<{ id: string }>(
    `SELECT DISTINCT p.beneficiary_id AS id
       FROM fraud_case_people p JOIN fraud_cases c ON c.id = p.case_id
      WHERE p.beneficiary_id = ANY($1::uuid[]) AND (p.fraud OR c.status <> 'closed')`,
    [ids],
  );
  for (const { id } of inCases) held.set(id, ["fraud_case"]);

  const { rows } = await client.query<PayeeSignals & { id: string; country: PayoutCountry }>(
    `SELECT e.beneficiary_id AS id, e.country,
            e.outside_area AND e.enrolled_at > s.at AS "outsideArea",
            CASE WHEN n.registered_at > s.at THEN n.name_score END AS "nameScore",
            CASE WHEN n.registered_at > s.at THEN n.sim_swapped_at END AS "simSwappedAt",
            coalesce(n.registered_at > s.at AND n.shared_with <> '{}', false) AS "sharesNumber"
       FROM enrollments e
       CROSS JOIN LATERAL (
         SELECT coalesce(max(closed_at), '-infinity') AS at FROM fraud_cases
          WHERE programme_id = e.programme_id AND subject_type = 'beneficiary'
            AND subject_id = e.beneficiary_id::text) s
       LEFT JOIN LATERAL (
         SELECT * FROM payout_numbers WHERE beneficiary_id = e.beneficiary_id
          ORDER BY registered_at DESC LIMIT 1) n ON true
      WHERE e.beneficiary_id = ANY($1::uuid[]) ORDER BY e.beneficiary_id`,
    [ids],
  );
  const { holdFrom } = await thresholdsOf(client, programmeId);
  for (const { id, country, ...facts } of rows) {
    const signals = payeeSignals(id, facts, now);
    if (signals.length === 0 || scoreOf(signals) < holdFrom) continue;
    const subject: Subject = { programmeId, country, type: "beneficiary", id };
    await lock(client, subject);
    await raise(client, subject, signals);
    held.set(id, [...(held.get(id) ?? []), ...signals.map(({ name }) => name)]);
  }
  return held;
}

export const CASE_STATUSES = ["open", "investigating", "confirmed", "closed"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
export interface FraudCase {
  id: string;
  programmeId: string;
  country: PayoutCountry;
  subjectType: Subject["type"];
  subjectId: string;
  status: CaseStatus;
  fraud: boolean | null;
  version: number;
  openedAt: Date;
  analyst: string | null;
  closedAt: Date | null;
  signals: { signal: string; score: number; people: number }[];
  people: { id: string; fraud: boolean }[];
}
const CASE = `SELECT c.id, c.programme_id AS "programmeId", c.country,
    c.subject_type AS "subjectType", c.subject_id AS "subjectId", c.status, c.fraud, c.version,
    c.opened_at AS "openedAt", c.analyst, c.closed_at AS "closedAt",
    (SELECT coalesce(json_agg(json_build_object('signal', signal, 'score', score,
              'people', people) ORDER BY score DESC, signal), '[]')
       FROM fraud_case_signals WHERE case_id = c.id) AS signals,
    (SELECT coalesce(json_agg(json_build_object('id', beneficiary_id, 'fraud', fraud)
              ORDER BY beneficiary_id), '[]')
       FROM fraud_case_people WHERE case_id = c.id) AS people
  FROM fraud_cases c`;
/** Tells Insights (D45): ids, statuses and who was found to be fraud, nothing else. */
async function announce(client: Queryable, found: FraudCase): Promise<void> {
  await enqueue(
    client,
    RiskCaseChangedV1,
    createEvent(RiskCaseChangedV1, {
      producer: "risk-svc",
      trace_id: eventTraceId(),
      aggregate_id: found.id,
      aggregate_version: found.version,
      payload: {
        case_id: found.id,
        programme_id: found.programmeId,
        country: found.country,
        subject_type: found.subjectType,
        status: found.status,
        fraud: found.fraud,
        fraud_beneficiary_ids: found.people.filter((p) => p.fraud).map((p) => p.id),
      },
    }),
  );
}

export const caseScore = (found: FraudCase): number =>
  scoreOf(found.signals.map(({ signal, score }) => ({ name: signal, score, people: [] })));

/** The newest first. `countries` and `programmes` are those the reader works in; `*` is all. */
export async function fraudCases(
  db: Queryable,
  status: CaseStatus | undefined,
  limit: number,
  scope: { countries: readonly string[]; programmes: readonly string[] },
): Promise<FraudCase[]> {
  const { rows } = await db.query<FraudCase>(
    `${CASE} WHERE ($1::text IS NULL OR c.status = $1)
        AND ('*' = ANY($3::text[]) OR c.country = ANY($3))
        AND ('*' = ANY($4::text[]) OR c.programme_id::text = ANY($4))
      ORDER BY c.opened_at DESC, c.id DESC LIMIT $2`,
    [status ?? null, limit, scope.countries, scope.programmes],
  );
  return rows;
}
export async function caseById(db: Queryable, id: string, lockIt = false): Promise<FraudCase> {
  const { rows } = await db.query<FraudCase>(
    `${CASE} WHERE c.id = $1 ${lockIt ? "FOR UPDATE OF c" : ""}`,
    [id],
  );
  if (rows[0] === undefined) throw new HttpProblem(404, "fraud_case_not_found");
  return rows[0];
}

export const CASE_DECISIONS = ["investigate", "confirm", "clear", "close"] as const;
export type CaseDecision = (typeof CASE_DECISIONS)[number];
/** Nothing is confirmed or cleared before somebody has looked into it. */
const MOVES: Record<CaseDecision, { from: CaseStatus; to: CaseStatus }> = {
  investigate: { from: "open", to: "investigating" },
  confirm: { from: "investigating", to: "confirmed" },
  clear: { from: "investigating", to: "closed" },
  close: { from: "confirmed", to: "closed" },
};

/**
 * Takes a case on. `confirm` names who was fraud: they are never paid again, and
 * what they were paid counts as lost. Everybody else in the case can be paid
 * once it is closed.
 */
export async function decideCase(
  pool: Pool,
  id: string,
  decision: { decision: CaseDecision; version: number; reason: string; people: readonly string[] },
  by: string,
): Promise<FraudCase> {
  const { from, to } = MOVES[decision.decision];
  const people = [...new Set(decision.people)].sort();
  if ((decision.decision === "confirm") !== people.length > 0) {
    throw new HttpProblem(422, "people_required", "Name who was fraud, when you confirm it.");
  }
  return withTransaction(pool, async (client) => {
    const before = await caseById(client, id, true);
    if (before.version !== decision.version) throw new HttpProblem(409, "version_conflict");
    if (before.status !== from) {
      throw new HttpProblem(409, "wrong_status", `The case is ${before.status}.`);
    }
    if (people.length > 0) {
      const { rowCount } = await client.query(
        `INSERT INTO fraud_case_people (case_id, beneficiary_id, fraud)
         SELECT $1, beneficiary_id, true FROM enrollments
          WHERE beneficiary_id = ANY($2::uuid[]) AND programme_id = $3
         ON CONFLICT (case_id, beneficiary_id) DO UPDATE SET fraud = true`,
        [id, people, before.programmeId],
      );
      if (rowCount !== people.length) {
        throw new HttpProblem(422, "not_in_programme", "Somebody named is not in this programme.");
      }
    }
    await client.query(
      `UPDATE fraud_cases SET status = $2, version = version + 1, analyst = coalesce(analyst, $3),
              fraud = CASE $4 WHEN 'confirm' THEN true WHEN 'clear' THEN false ELSE fraud END,
              closed_at = CASE WHEN $2 = 'closed' THEN now() END
        WHERE id = $1 AND status = $5`,
      [id, to, by, decision.decision, from],
    );
    const after = await caseById(client, id);
    await recordAudit(client, {
      producer: "risk-svc",
      actor: { type: "user", id: by },
      action: `fraud_case.${decision.decision}`,
      target: { type: "fraud_case", id },
      targetVersion: after.version,
      before,
      after,
      reason: decision.reason,
    });
    await announce(client, after);
    return after;
  });
}

export interface FraudLoss {
  programmeId: string;
  country: PayoutCountry;
  paid: Money;
  lost: Money;
  /** Lost of every one that was paid: 0.005 is the target's half percent (§1). */
  rate: number;
}
/** Paid to people found to be fraud, of everything paid, by programme. */
export async function fraudLoss(db: Queryable): Promise<FraudLoss[]> {
  const { rows } = await db.query<{
    programmeId: string;
    country: PayoutCountry;
    currency: CurrencyCode;
    paid: string;
    lost: string;
  }>(
    `SELECT programme_id AS "programmeId", country, currency, sum(amount)::text AS paid,
            coalesce(sum(amount) FILTER (WHERE EXISTS (
              SELECT FROM fraud_case_people f
               WHERE f.beneficiary_id = p.beneficiary_id AND f.fraud)), 0)::text AS lost
       FROM payments p GROUP BY programme_id, country, currency
      ORDER BY programme_id, currency`,
  );
  return rows.map(({ programmeId, country, currency, paid, lost }) => ({
    programmeId,
    country,
    paid: fromMinor(paid, currency),
    lost: fromMinor(lost, currency),
    rate: Number((BigInt(lost) * 1_000_000n) / BigInt(paid)) / 1_000_000,
  }));
}
export const FRAUD_LOSS_TARGET = 0.005;
