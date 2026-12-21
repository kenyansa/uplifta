// The lifecycle of §9.1, and the one way to change where somebody is in it.
import { prepareAudit } from "@uplifta/audit-client";
import {
  BeneficiaryChangedV1,
  beneficiaryStatus,
  createEvent,
  uuidV7,
  type PayoutCountry,
} from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import { enqueueAll, prepare } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import type { Actor } from "./programmes.ts";

export const STATUSES = beneficiaryStatus.options;
export type Status = (typeof STATUSES)[number];

/** The way to being paid, in order. */
const PATH = [
  "censused",
  "enrolled",
  "verified",
  "eligible",
  "approved",
  "active",
  "graduated",
] as const;
type Step = (typeof PATH)[number];
const ASIDE = ["rejected", "on_hold", "flagged", "withdrawn"] as const;
export type Held = "on_hold" | "flagged";
const isHeld = (status: Status): status is Held => status === "on_hold" || status === "flagged";

/** Whether somebody may go from one to the other. From a hold, only back to where they were. */
export function mayGo(from: Status, to: Status, heldFrom: Status | null = null): boolean {
  if (isHeld(from)) return to === heldFrom || to === "rejected" || to === "withdrawn";
  const at = PATH.indexOf(from as Step);
  // Rejected, withdrawn and graduated are the end.
  if (at === -1 || from === "graduated") return false;
  return to === PATH[at + 1] || (ASIDE as readonly Status[]).includes(to);
}

export interface Beneficiary {
  id: string;
  programmeId: string;
  country: PayoutCountry;
  status: Status;
  language: string;
  version: number;
  heldFrom: Status | null;
  householdId: string | null;
  recordedBy: string | null;
  enrollmentId: string | null;
  enrolledBy: string | null;
  enrolledAt: Date | null;
  verifiedBy: string | null;
  registrationCode: string | null;
  nameToken: string;
  nationalIdToken: string | null;
  birthToken: string | null;
}
const BENEFICIARY = `SELECT b.id, b.programme_id AS "programmeId", b.country, b.status, b.language,
    b.version, b.held_from AS "heldFrom", b.household_id AS "householdId",
    h.recorded_by AS "recordedBy", b.enrollment_id AS "enrollmentId",
    b.enrolled_by AS "enrolledBy", b.enrolled_at AS "enrolledAt", b.verified_by AS "verifiedBy",
    b.registration_code AS "registrationCode", b.full_name_token AS "nameToken",
    b.national_id_token AS "nationalIdToken", b.date_of_birth_token AS "birthToken"
  FROM beneficiaries b LEFT JOIN households h ON h.id = b.household_id`;

export async function findBeneficiary(
  db: Queryable,
  id: string,
  lock = false,
): Promise<Beneficiary | undefined> {
  const { rows } = await db.query<Beneficiary>(
    `${BENEFICIARY} WHERE b.id = $1 ${lock ? "FOR UPDATE OF b" : ""}`,
    [id],
  );
  return rows[0];
}
export async function beneficiaryById(
  db: Queryable,
  id: string,
  lock = false,
): Promise<Beneficiary> {
  const found = await findBeneficiary(db, id, lock);
  if (found === undefined) throw new HttpProblem(404, "beneficiary_not_found");
  return found;
}

/** One page of a programme's people, in the order of their ids. */
export async function listBeneficiaries(
  db: Queryable,
  programmeId: string,
  {
    status,
    after,
    limit,
    toVerifyBy,
  }: { status: Status | undefined; after: string | undefined; limit: number; toVerifyBy?: string },
): Promise<{ beneficiaries: Beneficiary[]; next: string | null }> {
  const { rows } = await db.query<Beneficiary>(
    `${BENEFICIARY} WHERE b.programme_id = $1 AND ($2::text IS NULL OR b.status = $2)
        AND ($3::uuid IS NULL OR b.id > $3)
        AND ($5::text IS NULL OR (b.enrolled_by IS DISTINCT FROM $5
          AND h.recorded_by IS DISTINCT FROM $5 AND EXISTS (
            SELECT FROM payout_instruments i WHERE i.beneficiary_id = b.id AND i.active)))
      ORDER BY b.id LIMIT $4`,
    [programmeId, status ?? null, after ?? null, limit + 1, toVerifyBy ?? null],
  );
  const page = rows.slice(0, limit);
  return { beneficiaries: page, next: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
}

/** Whoever counted or enrolled somebody does not also judge them (§5.4). */
export function requireOther(person: Beneficiary, who: string): void {
  if (person.enrolledBy === who || person.recordedBy === who) {
    throw new HttpProblem(403, "separation_of_duties", "Whoever enrolled them cannot do this.");
  }
}

export function requireVersion(record: { version: number }, seen: number): void {
  if (record.version !== seen) {
    throw new HttpProblem(409, "version_conflict", "Somebody changed this meanwhile: look again.");
  }
}

export interface OpenReason {
  reason: string;
  subject: string;
  openedAt: Date;
}
export async function openReasons(db: Queryable, id: string): Promise<OpenReason[]> {
  const { rows } = await db.query<OpenReason>(
    `SELECT reason, subject, opened_at AS "openedAt" FROM review_reasons
      WHERE beneficiary_id = $1 AND closed_at IS NULL ORDER BY opened_at, reason`,
    [id],
  );
  return rows;
}

/** Their state as it goes on the audit trail: no tokens, which say nothing there. */
const auditable = ({ id, status, heldFrom, version }: Beneficiary) => ({
  id,
  status,
  held_from: heldFrom,
  version,
});

/** Tells the others, and the audit trail. `before` is null for somebody new. */
export async function announceChange(
  client: Queryable,
  before: Beneficiary | null,
  after: Beneficiary,
  { actor, action, reason }: { actor: Actor; action: string; reason?: string | undefined },
): Promise<void> {
  const reasons = (await openReasons(client, after.id)).map((each) => each.reason);
  await client.query(
    `INSERT INTO beneficiary_history (id, beneficiary_id, version, action, actor_type, actor_id,
        status, previous_status, review_reasons, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      uuidV7(),
      after.id,
      after.version,
      action,
      actor.type,
      actor.id,
      after.status,
      before?.status ?? null,
      [...new Set(reasons)],
      reason ?? null,
    ],
  );
  await enqueueAll(client, [
    prepare(
      BeneficiaryChangedV1,
      createEvent(BeneficiaryChangedV1, {
        producer: "registry-svc",
        trace_id: eventTraceId(),
        aggregate_id: after.id,
        aggregate_version: after.version,
        payload: {
          beneficiary_id: after.id,
          programme_id: after.programmeId,
          country: after.country,
          status: after.status,
          previous_status: before?.status ?? null,
          review_reasons: [...new Set(reasons)],
        },
      }),
    ),
    prepareAudit({
      producer: "registry-svc",
      actor,
      action,
      target: { type: "beneficiary", id: after.id },
      targetVersion: after.version,
      before: before && auditable(before),
      after: { ...auditable(after), review_reasons: reasons },
      ...(reason === undefined ? {} : { reason }),
    }),
  ]);
}

export interface Move {
  to: Status;
  actor: Actor;
  action: string;
  reason?: string | undefined;
}

/** Moves somebody on. Call it with the row locked, in the change's own transaction. */
export async function move(
  client: Queryable,
  person: Beneficiary,
  { to, ...why }: Move,
): Promise<Beneficiary> {
  if (!mayGo(person.status, to, person.heldFrom)) {
    throw new HttpProblem(409, "wrong_status", `They are ${person.status}: not possible now.`);
  }
  const { rowCount } = await client.query(
    `UPDATE beneficiaries SET status = $2, version = version + 1,
        held_from = CASE WHEN $2 IN ('on_hold', 'flagged') THEN status END
      WHERE id = $1 AND status = $3 AND version = $4`,
    [person.id, to, person.status, person.version],
  );
  if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
  const after = await beneficiaryById(client, person.id);
  await announceChange(client, person, after, why);
  return after;
}

/** Somebody independent has to call them. One call at a time. */
export async function openBackCheck(
  client: Queryable,
  id: string,
  why: "sample" | "review",
): Promise<void> {
  await client.query(
    `INSERT INTO back_checks (id, beneficiary_id, why) VALUES ($1, $2, $3)
     ON CONFLICT (beneficiary_id) WHERE status = 'open' DO NOTHING`,
    [uuidV7(), id, why],
  );
}
export async function requireCalled(db: Queryable, id: string): Promise<void> {
  const { rows } = await db.query(
    "SELECT FROM back_checks WHERE beneficiary_id = $1 AND status = 'open'",
    [id],
  );
  if (rows.length > 0) {
    throw new HttpProblem(409, "back_check_open", "Somebody independent has to call them first.");
  }
}

/** Put on hold by a member of staff: they know why, so nobody needs to be called. */
export const HELD_BY_STAFF = "held_by_staff";
/** Sent back to whoever enrolled them, to put a mistake right (§9.3). Nobody needs to call either. */
export const NEEDS_CORRECTION = "needs_correction";
/** Held for a grievance (§9.2 KYB-7): whoever resolves it looks into it, so no call either. */
export const GRIEVANCE_HOLD = "grievance";
const NO_CALL: readonly string[] = [HELD_BY_STAFF, NEEDS_CORRECTION, GRIEVANCE_HOLD];

/** Opens a reason to look at somebody, and has them called. Open already: nothing new. */
export async function openReason(
  client: Queryable,
  id: string,
  reason: string,
  subject = "",
): Promise<void> {
  await client.query(
    `INSERT INTO review_reasons (id, beneficiary_id, reason, subject) VALUES ($1, $2, $3, $4)
     ON CONFLICT (beneficiary_id, reason, subject) WHERE closed_at IS NULL DO NOTHING`,
    [uuidV7(), id, reason, subject],
  );
  if (!NO_CALL.includes(reason)) await openBackCheck(client, id, "review");
}

/** Sets somebody aside until a person has looked. Aside already: one more reason. */
export async function setAside(
  client: Queryable,
  person: Beneficiary,
  to: Held,
  reason: { name: string; subject?: string },
  why: Omit<Move, "to">,
): Promise<Beneficiary> {
  await openReason(client, person.id, reason.name, reason.subject);
  if (!isHeld(person.status)) return move(client, person, { to, ...why });
  const { rowCount } = await client.query(
    "UPDATE beneficiaries SET version = version + 1 WHERE id = $1 AND version = $2",
    [person.id, person.version],
  );
  if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
  const after = await beneficiaryById(client, person.id);
  await announceChange(client, person, after, why);
  return after;
}

export const isAside = (person: Beneficiary): boolean => isHeld(person.status);
