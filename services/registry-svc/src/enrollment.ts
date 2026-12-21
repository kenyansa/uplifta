// Enrollment by a field officer, and what people decide about somebody (§9).
import { randomInt } from "node:crypto";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import type { Logger } from "@uplifta/logger";
import { activeInstrument } from "./agents.ts";
import { checkPerson, requireLookedFor, tryNow } from "./duplicates.ts";
import {
  GRIEVANCE_HOLD,
  HELD_BY_STAFF,
  NEEDS_CORRECTION,
  announceChange,
  beneficiaryById,
  findBeneficiary,
  isAside,
  move,
  openReason,
  openReasons,
  requireCalled,
  requireOther,
  requireVersion,
  setAside,
  type Beneficiary,
  type Status,
} from "./lifecycle.ts";
import { areaAround, areas, cellOf, recordConsent, type Consent } from "./places.ts";
import { TEMPLATES, programmeById, type Programme } from "./programmes.ts";
import type { Vault } from "./vault.ts";
import { requireNameCheck } from "./verification.ts";

/** No 0, 1, O or I: it is read aloud and written down. */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () =>
  Array.from({ length: 8 }, () => LETTERS.charAt(randomInt(LETTERS.length))).join("");

export interface NewEnrollment {
  id: string;
  programmeId: string;
  beneficiaryId: string;
  fullName: string;
  nationalId: string;
  dateOfBirth: string;
  place: string;
  language: string;
  /** For somebody nobody counted. Who was counted has agreed already. */
  consent: Consent | undefined;
  /** When it was done, by the phone's clock set right. Undefined: not from a phone. */
  recordedAt?: Date | undefined;
}

/** Why a person has to look at this enrollment before anything else happens (KYB-1). */
export async function doubts(
  db: Queryable,
  programme: Programme,
  household: string | null,
  cell: string,
): Promise<string[]> {
  const found: string[] = [];
  if (TEMPLATES[programme.template].censusRequired) {
    const { rows } = await db.query<{ late: boolean; outside: boolean }>(
      `SELECT after_announcement AS late, area_id IS NULL AS outside FROM households
        WHERE id = $1`,
      [household],
    );
    if (rows[0] === undefined) found.push("not_in_census");
    if (rows[0]?.late === true) found.push("counted_after_announcement");
    if (rows[0]?.outside === true) found.push("counted_outside_area");
  }
  // An emergency programme without any area is for everybody there.
  const drawn =
    TEMPLATES[programme.template].censusRequired || (await areas(db, programme.id)).length > 0;
  if (drawn && (await areaAround(db, programme.id, cell)) === null) {
    found.push("outside_target_area");
  }
  return found;
}

/** Safe to repeat with one id. Nobody is refused for being a surprise: they are flagged. */
export async function enroll(
  stores: { pool: Pool; vault: Vault; logger: Logger },
  enrollment: NewEnrollment,
  officer: string,
): Promise<{ beneficiary: Beneficiary; created: boolean }> {
  const { pool, vault, logger } = stores;
  const { id, programmeId, beneficiaryId, consent } = enrollment;
  const { country } = await programmeById(pool, programmeId);
  const tokens = await vault.tokenise(id, country, [
    { kind: "full_name", value: enrollment.fullName },
    { kind: "national_id", value: enrollment.nationalId },
    { kind: "date_of_birth", value: enrollment.dateOfBirth },
    { kind: "gps", value: enrollment.place },
  ]);
  const cell = cellOf(enrollment.place);
  const done = await withTransaction(pool, async (client) => {
    const programme = await programmeById(client, programmeId);
    const known = await findBeneficiary(client, beneficiaryId, true);
    if (known !== undefined && known.programmeId !== programmeId) {
      throw new HttpProblem(409, "enrollment_conflict", "They are in another programme.");
    }
    if (known?.enrollmentId === id) return { beneficiary: known, created: false };
    if (known !== undefined && known.status !== "censused") {
      throw new HttpProblem(409, "wrong_status", `They are ${known.status}: not possible now.`);
    }
    if (known === undefined) {
      if (consent === undefined) throw new HttpProblem(422, "consent_required");
      await client.query(
        `INSERT INTO beneficiaries (id, programme_id, country, status, language, full_name_token)
         VALUES ($1, $2, $3, 'censused', $4, $5)`,
        [beneficiaryId, programmeId, country, enrollment.language, tokens[0]],
      );
      await recordConsent(client, beneficiaryId, consent, officer);
    }
    const actor = { type: "user", id: officer } as const;
    const reasons = await doubts(client, programme, known?.householdId ?? null, cell);
    for (const reason of reasons) await openReason(client, beneficiaryId, reason);
    await client.query(
      `UPDATE beneficiaries
          SET status = $2, held_from = $3, version = version + $4, language = $5,
              full_name_token = $6, national_id_token = $7, date_of_birth_token = $8,
              enrolled_location_token = $9, enrolled_cell = $10, enrollment_id = $11,
              enrolled_by = $12, enrolled_at = now(), registration_code = $13,
              enrollment_recorded_at = $14
        WHERE id = $1 AND status = 'censused'`,
      [
        beneficiaryId,
        reasons.length > 0 ? "flagged" : "enrolled",
        reasons.length > 0 ? "enrolled" : null,
        known === undefined ? 0 : 1,
        enrollment.language,
        ...tokens,
        cell,
        id,
        officer,
        newCode(),
        enrollment.recordedAt ?? null,
      ],
    );
    const beneficiary = await beneficiaryById(client, beneficiaryId);
    await announceChange(client, known ?? null, beneficiary, {
      actor,
      action: "beneficiary.enrolled",
    });
    return { beneficiary, created: true };
  });
  await tryNow(checkPerson(stores, beneficiaryId), logger);
  return { ...done, beneficiary: await beneficiaryById(pool, beneficiaryId) };
}

export const DECISIONS = [
  "hold",
  "release",
  "reject",
  "withdraw",
  "approve",
  "graduate",
  "return",
] as const;
export type Decision = (typeof DECISIONS)[number];
const ENDS: Record<Exclude<Decision, "release">, Status> = {
  hold: "on_hold",
  return: "on_hold",
  reject: "rejected",
  withdraw: "withdrawn",
  approve: "approved",
  graduate: "graduated",
};
/** These put somebody nearer to being paid, so whoever enrolled them cannot take them. */
const FORWARD: readonly Decision[] = ["release", "approve"];

export async function decide(
  pool: Pool,
  id: string,
  { decision, version, reason }: { decision: Decision; version: number; reason: string },
  by: string,
): Promise<Beneficiary> {
  return withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, id, true);
    requireVersion(person, version);
    // Only resolving the grievance lifts its hold (D42).
    const grieving = (await openReasons(client, id)).some((open) => open.reason === GRIEVANCE_HOLD);
    if (decision === "release" && grieving) {
      throw new HttpProblem(409, "grievance_open", "A grievance holds them: resolve it first.");
    }
    if (FORWARD.includes(decision)) {
      requireOther(person, by);
      await requireCalled(client, id);
      await requireLookedFor(client, id);
      requireNameCheck(await activeInstrument(client, id));
    }
    if (decision === "approve" && person.verifiedBy === by) {
      throw new HttpProblem(403, "separation_of_duties", "Whoever verified them cannot do this.");
    }
    const why = {
      actor: { type: "user", id: by },
      action: `beneficiary.${decision}`,
      reason,
    } as const;
    if (decision === "hold") await openReason(client, id, HELD_BY_STAFF);
    if (decision === "return") {
      // Before verification only: after it, what was checked must stay what it was.
      if (person.verifiedBy !== null) {
        throw new HttpProblem(409, "not_correctable", "They were verified: hold them instead.");
      }
      return setAside(client, person, "on_hold", { name: NEEDS_CORRECTION }, why);
    }
    if (decision !== "release") return move(client, person, { to: ENDS[decision], ...why });
    if (!isAside(person) || person.heldFrom === null) {
      throw new HttpProblem(409, "wrong_status", `They are ${person.status}: not possible now.`);
    }
    await client.query(
      `UPDATE review_reasons SET closed_at = now(), closed_by = $2
        WHERE beneficiary_id = $1 AND closed_at IS NULL`,
      [id, by],
    );
    return move(client, person, { to: person.heldFrom, ...why });
  });
}
