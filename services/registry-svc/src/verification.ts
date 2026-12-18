// Verifying somebody, and the calls that check the verifiers (§9.2 KYB-4).
import { randomInt } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { activeInstrument } from "./agents.ts";
import type { IdRegistry } from "./checks.ts";
import { requireLookedFor } from "./duplicates.ts";
import {
  beneficiaryById,
  listBeneficiaries,
  move,
  openBackCheck,
  requireOther,
  requireVersion,
  setAside,
  type Beneficiary,
} from "./lifecycle.ts";
import { programmeById } from "./programmes.ts";
import type { Vault } from "./vault.ts";

export interface Verifying {
  pool: Pool;
  vault: Vault;
  idRegistry: IdRegistry;
  /** Whether somebody is in a sample of this many in a hundred. */
  sampled?: (percent: number) => boolean;
}
const byChance = (percent: number) => randomInt(100) < percent;

/** Whom this person may verify now: enrolled, with a number, and not by them. */
export const verificationQueue = (
  db: Queryable,
  programmeId: string,
  who: string,
  page: { after: string | undefined; limit: number },
) => listBeneficiaries(db, programmeId, { status: "enrolled", ...page, toVerifyBy: who });

/** What somebody has already looked into and let pass, for the same number or person. */
async function accepted(db: Queryable, id: string): Promise<Set<string>> {
  const { rows } = await db.query<{ reason: string }>(
    "SELECT DISTINCT reason FROM review_reasons WHERE beneficiary_id = $1 AND closed_at IS NOT NULL",
    [id],
  );
  return new Set(rows.map(({ reason }) => reason));
}

/**
 * Verifies somebody. The verifier has their ID card and types its number, which
 * has to be the one the enroller typed. The register then says whose it is. Any
 * doubt sets them aside; if a person let the same doubt pass before, it stands.
 */
export async function verify(
  { pool, vault, idRegistry, sampled = byChance }: Verifying,
  id: string,
  { nationalId, version }: { nationalId: string; version: number },
  by: string,
): Promise<Beneficiary> {
  const seen = await beneficiaryById(pool, id);
  requireVersion(seen, version);
  requireOther(seen, by);
  if (seen.status !== "enrolled" || seen.nationalIdToken === null || seen.birthToken === null) {
    throw new HttpProblem(409, "wrong_status", `They are ${seen.status}: not possible now.`);
  }
  const number = await activeInstrument(pool, id);
  if (number === undefined) throw new HttpProblem(409, "no_payout_number");
  requireNameCheck(number);
  await requireLookedFor(pool, id);
  if ((await vault.compare(seen.nationalIdToken, nationalId)) !== 100) {
    throw new HttpProblem(422, "id_number_differs", "It is not the number they enrolled with.");
  }
  const { minNameScore, backCheckPercent } = await programmeById(pool, seen.programmeId);
  const found = await idRegistry.find(seen.country, nationalId).catch(() => {
    throw new HttpProblem(503, "id_registry_unavailable");
  });
  const nameScore = found && (await vault.compare(seen.nameToken, found.fullName));
  const born = found && (await vault.compare(seen.birthToken, found.dateOfBirth)) === 100;

  return withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, id, true);
    // A new number or another decision meanwhile changes the version, or the number.
    requireVersion(person, version);
    if ((await activeInstrument(client, id))?.id !== number.id) {
      throw new HttpProblem(409, "version_conflict");
    }
    await client.query(
      `INSERT INTO id_checks (id, beneficiary_id, checked_by, found, name_score, birth_date_matches)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [uuidV7(), id, by, found !== null, nameScore, born],
    );
    const doubts = [
      ...(found === null ? ["id_not_found"] : []),
      ...(nameScore !== null && nameScore < minNameScore ? ["id_name_mismatch"] : []),
      ...(born === false ? ["birth_date_mismatch"] : []),
    ];
    const passed = await accepted(client, id);
    const open = doubts.filter((doubt) => !passed.has(doubt));
    const why = { actor: { type: "user", id: by }, action: "beneficiary.held_by_check" } as const;
    if (open.length > 0) {
      let held = person;
      for (const name of open) held = await setAside(client, held, "on_hold", { name }, why);
      return held;
    }
    await client.query(
      "UPDATE beneficiaries SET verified_by = $2, verified_at = now() WHERE id = $1",
      [id, by],
    );
    const verified = await move(client, person, {
      to: "verified",
      actor: why.actor,
      action: "beneficiary.verified",
    });
    if (sampled(backCheckPercent)) await openBackCheck(client, id, "sample");
    return verified;
  });
}

/** A rail that did not answer has not said yes. */
export function requireNameCheck(number: { nameCheck: string | null } | undefined): void {
  if (number?.nameCheck === "unavailable") {
    throw new HttpProblem(
      409,
      "name_check_missing",
      "The rail did not say whose number it is: the agent has to send it again.",
    );
  }
}

export interface BackCheck {
  id: string;
  beneficiaryId: string;
  programmeId: string;
  country: Beneficiary["country"];
  why: "sample" | "review";
  status: "open" | "confirmed" | "not_confirmed";
  attempts: number;
  version: number;
  createdAt: Date;
}
const BACK_CHECK = `SELECT c.id, c.beneficiary_id AS "beneficiaryId",
    b.programme_id AS "programmeId", b.country, c.why, c.status, c.attempts, c.version,
    c.created_at AS "createdAt"
  FROM back_checks c JOIN beneficiaries b ON b.id = c.beneficiary_id
  LEFT JOIN households h ON h.id = b.household_id`;
/** Nobody who counted, enrolled, verified or already called them. */
const INDEPENDENT = (who: string) => `
  b.enrolled_by IS DISTINCT FROM ${who} AND h.recorded_by IS DISTINCT FROM ${who}
  AND b.verified_by IS DISTINCT FROM ${who} AND NOT EXISTS (
    SELECT FROM back_checks d WHERE d.beneficiary_id = b.id AND d.done_by = ${who})`;

/** The calls this person may make, the oldest first. */
export async function backChecks(
  db: Queryable,
  programmeId: string,
  who: string,
  limit: number,
): Promise<BackCheck[]> {
  const { rows } = await db.query<BackCheck>(
    `${BACK_CHECK} WHERE b.programme_id = $1 AND c.status = 'open'
        AND b.status NOT IN ('rejected', 'withdrawn', 'graduated') AND ${INDEPENDENT("$2")}
      ORDER BY c.created_at, c.id LIMIT $3`,
    [programmeId, who, limit],
  );
  return rows;
}
export async function backCheckById(db: Queryable, id: string): Promise<BackCheck> {
  const { rows } = await db.query<BackCheck>(`${BACK_CHECK} WHERE c.id = $1`, [id]);
  if (rows[0] === undefined) throw new HttpProblem(404, "back_check_not_found");
  return rows[0];
}

export const OUTCOMES = ["confirmed", "not_confirmed", "unreachable"] as const;

/** What came of a call. `not_confirmed` flags them, and somebody else has to call again. */
export async function closeBackCheck(
  pool: Pool,
  id: string,
  answer: { outcome: (typeof OUTCOMES)[number]; version: number; reason: string },
  by: string,
): Promise<BackCheck> {
  const { outcome, version, reason } = answer;
  return withTransaction(pool, async (client) => {
    const { beneficiaryId } = await backCheckById(client, id);
    // The person first, as everywhere else, so that nobody waits for each other.
    const person = await beneficiaryById(client, beneficiaryId, true);
    const before = await backCheckById(client, id);
    const { rows } = await client.query(`${BACK_CHECK} WHERE c.id = $1 AND ${INDEPENDENT("$2")}`, [
      id,
      by,
    ]);
    if (rows.length === 0) {
      throw new HttpProblem(403, "separation_of_duties", "Somebody independent has to call.");
    }
    requireVersion(before, version);
    if (before.status !== "open") throw new HttpProblem(409, "wrong_status");
    if (["rejected", "withdrawn", "graduated"].includes(person.status)) {
      throw new HttpProblem(409, "wrong_status", `They are ${person.status}.`);
    }
    const done = outcome !== "unreachable";
    await client.query(
      `UPDATE back_checks SET attempts = attempts + 1, version = version + 1, status = $2,
              done_by = CASE WHEN $3 THEN $4 END, done_at = CASE WHEN $3 THEN now() END
        WHERE id = $1 AND status = 'open'`,
      [id, done ? outcome : "open", done, by],
    );
    const actor = { type: "user", id: by } as const;
    const after = await backCheckById(client, id);
    await recordAudit(client, {
      producer: "registry-svc",
      actor,
      action: `back_check.${outcome}`,
      target: { type: "back_check", id },
      targetVersion: after.version,
      before,
      after,
      reason,
    });
    if (outcome === "not_confirmed") {
      const why = { actor, action: "beneficiary.back_check_failed", reason };
      await setAside(client, person, "flagged", { name: "back_check_failed", subject: id }, why);
    }
    return after;
  });
}
