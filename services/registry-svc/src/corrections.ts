// An officer puts right what they took down (§9.3, D32). Only until somebody
// has verified the person: after that, what was checked must stay what it
// was, and a change waits for a person instead. A correction never moves
// anybody nearer to being paid; doubts it raises set them aside.
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { HttpProblem } from "@uplifta/service";
import { checkPerson, tryNow } from "./duplicates.ts";
import { doubts } from "./enrollment.ts";
import {
  NEEDS_CORRECTION,
  announceChange,
  beneficiaryById,
  setAside,
  type Beneficiary,
  type Status,
} from "./lifecycle.ts";
import { areaAround, cellOf } from "./places.ts";
import { programmeById } from "./programmes.ts";
import type { Vault } from "./vault.ts";

const CORRECTABLE: readonly Status[] = ["censused", "enrolled", "flagged", "on_hold"];

export function requireCorrectable(person: Beneficiary): void {
  if (person.verifiedBy !== null || !CORRECTABLE.includes(person.status)) {
    throw new HttpProblem(409, "not_correctable", `They are ${person.status}: a person decides.`);
  }
}

async function alreadyApplied(pool: Pool, beneficiaryId: string, revisionId: string) {
  const { rows } = await pool.query<{ done: boolean }>(
    "SELECT corrected_by = $2 AS done FROM beneficiaries WHERE id = $1",
    [beneficiaryId, revisionId],
  );
  return rows[0]?.done === true;
}

interface Stores {
  pool: Pool;
  vault: Vault;
  logger: Logger;
}

export interface HouseholdCorrection {
  revisionId: string;
  householdId: string;
  beneficiaryId: string;
  fullName: string;
  language: string;
  place: string;
  members: number;
}

/** Where the house is, how many live there, and while they are only counted, their name. */
export async function correctHousehold(
  { pool, vault }: Stores,
  change: HouseholdCorrection,
  officer: string,
): Promise<Beneficiary> {
  const { revisionId, beneficiaryId } = change;
  if (await alreadyApplied(pool, beneficiaryId, revisionId)) {
    return beneficiaryById(pool, beneficiaryId);
  }
  const before = await beneficiaryById(pool, beneficiaryId);
  if (before.householdId !== change.householdId || before.recordedBy !== officer) {
    throw new HttpProblem(409, "household_conflict", "This is another household's.");
  }
  requireCorrectable(before);
  const [locationToken = "", nameToken = ""] = await vault.tokenise(revisionId, before.country, [
    { kind: "gps", value: change.place },
    { kind: "full_name", value: change.fullName },
  ]);
  const cell = cellOf(change.place);
  return withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, beneficiaryId, true);
    requireCorrectable(person);
    await client.query(
      `UPDATE households SET location_token = $2, cell = $3, area_id = $4, members = $5
        WHERE id = $1`,
      [
        change.householdId,
        locationToken,
        cell,
        await areaAround(client, person.programmeId, cell),
        change.members,
      ],
    );
    // Once enrolled, their name is what the enrollment says.
    const counted = person.status === "censused";
    await client.query(
      `UPDATE beneficiaries
          SET version = version + 1, corrected_by = $2,
              full_name_token = CASE WHEN $3 THEN $4 ELSE full_name_token END,
              language = CASE WHEN $3 THEN $5 ELSE language END
        WHERE id = $1`,
      [beneficiaryId, revisionId, counted, nameToken, change.language],
    );
    const after = await beneficiaryById(client, beneficiaryId);
    await announceChange(client, person, after, {
      actor: { type: "user", id: officer },
      action: "household.corrected",
    });
    return after;
  });
}

export interface EnrollmentCorrection {
  revisionId: string;
  enrollmentId: string;
  beneficiaryId: string;
  fullName: string;
  nationalId: string;
  dateOfBirth: string;
  place: string;
  language: string;
}

/**
 * Everything the enrollment took. They are looked for among others again, and
 * a new doubt sets them aside. A request to correct is answered, but whoever
 * held them still has to release them.
 */
export async function correctEnrollment(
  stores: Stores,
  change: EnrollmentCorrection,
  officer: string,
): Promise<Beneficiary> {
  const { pool, vault, logger } = stores;
  const { revisionId, beneficiaryId } = change;
  if (await alreadyApplied(pool, beneficiaryId, revisionId)) {
    return beneficiaryById(pool, beneficiaryId);
  }
  const before = await beneficiaryById(pool, beneficiaryId);
  if (before.enrollmentId !== change.enrollmentId || before.enrolledBy !== officer) {
    throw new HttpProblem(409, "enrollment_conflict", "This is another enrollment.");
  }
  requireCorrectable(before);
  const tokens = await vault.tokenise(revisionId, before.country, [
    { kind: "full_name", value: change.fullName },
    { kind: "national_id", value: change.nationalId },
    { kind: "date_of_birth", value: change.dateOfBirth },
    { kind: "gps", value: change.place },
  ]);
  const cell = cellOf(change.place);
  await withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, beneficiaryId, true);
    requireCorrectable(person);
    const programme = await programmeById(client, person.programmeId);
    await client.query(
      `UPDATE beneficiaries
          SET version = version + 1, corrected_by = $2, language = $3, full_name_token = $4,
              national_id_token = $5, date_of_birth_token = $6, enrolled_location_token = $7,
              enrolled_cell = $8, duplicates_checked_at = NULL
        WHERE id = $1`,
      [beneficiaryId, revisionId, change.language, ...tokens, cell],
    );
    await client.query(
      `UPDATE review_reasons SET closed_at = now(), closed_by = $2
        WHERE beneficiary_id = $1 AND reason = $3 AND closed_at IS NULL`,
      [beneficiaryId, officer, NEEDS_CORRECTION],
    );
    const actor = { type: "user", id: officer } as const;
    let after = await beneficiaryById(client, beneficiaryId);
    await announceChange(client, person, after, { actor, action: "enrollment.corrected" });
    // A doubt somebody settled already does not come up again.
    const { rows: settled } = await client.query<{ reason: string }>(
      "SELECT DISTINCT reason FROM review_reasons WHERE beneficiary_id = $1 AND closed_at IS NOT NULL",
      [beneficiaryId],
    );
    const known = new Set(settled.map(({ reason }) => reason));
    const found = await doubts(client, programme, person.householdId, cell);
    for (const reason of found.filter((each) => !known.has(each))) {
      after = await setAside(
        client,
        after,
        "flagged",
        { name: reason },
        {
          actor,
          action: "beneficiary.flagged",
        },
      );
    }
  });
  await tryNow(checkPerson(stores, beneficiaryId), logger);
  return beneficiaryById(pool, beneficiaryId);
}
