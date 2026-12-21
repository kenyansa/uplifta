// Is somebody here already (§9.2 KYB-5)? vault-svc looks, because only it can
// read names; here are candidates and scores. A person decides, and nobody is
// ever merged.
import {
  BeneficiaryEnrolledV2,
  PayoutNumberRegisteredV1,
  createEvent,
  type PayoutCountry,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { eventTraceId } from "@uplifta/logger";
import { enqueueAll, prepare } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import { gridDisk } from "h3-js";
import { beneficiaryById, setAside, type Beneficiary, type Held } from "./lifecycle.ts";
import type { Vault } from "./vault.ts";

/** From this score somebody is flagged at once. Below it, a person looks first. */
export const FLAG_FROM = 90;
/** A family may share a phone; more people than this do not. */
export const MOST_PER_NUMBER = 3;
/** What one agent can honestly register in a day, with each person in front of them. */
export const MOST_PER_AGENT_AND_DAY = 60;
/** How many neighbours vault-svc is asked about at once. */
const NEAR_AT_ONCE = 500;

interface Stores {
  pool: Pool;
  vault: Vault;
}
interface Candidate {
  id: string;
  why: "same_national_id" | "same_number" | "similar";
  score: number | null;
}
interface Doubt {
  to: Held;
  name: string;
  subject: string;
}
const ENDED = ["rejected", "withdrawn", "graduated"];

/** Keeps what was found, and sets them aside for it. Call it with the row locked. */
async function keep(
  client: Queryable,
  person: Beneficiary,
  candidates: readonly Candidate[],
  doubts: readonly Doubt[],
): Promise<void> {
  for (const { id, why, score } of candidates) {
    await client.query(
      `INSERT INTO duplicate_candidates (beneficiary_id, other_id, why, score)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [person.id, id, why, score],
    );
  }
  if (ENDED.includes(person.status)) return;
  // What flags them goes first: it says where they are set aside.
  const ordered = [...doubts].sort(
    (a, b) => Number(b.to === "flagged") - Number(a.to === "flagged"),
  );
  let held = person;
  for (const { to, name, subject } of ordered) {
    held = await setAside(
      client,
      held,
      to,
      { name, subject },
      {
        actor: { type: "system", id: "duplicate-check" },
        action: "beneficiary.duplicate_suspected",
      },
    );
  }
}

/**
 * Looks for somebody's ID number and for similar people, around them and in the
 * whole country. After their enrollment is committed: of two enrolled at the
 * same moment, whoever is looked at last sees the other.
 */
export async function checkPerson({ pool, vault }: Stores, id: string): Promise<void> {
  const { rows } = await pool.query<{
    country: PayoutCountry;
    cell: string;
    name: string;
    nationalId: string;
    place: string;
    officer: string;
    enrolledAt: Date;
    recordedAt: Date | null;
    outside: boolean;
  }>(
    `SELECT country, enrolled_cell AS cell, full_name_token AS name,
            national_id_token AS "nationalId", enrolled_location_token AS place,
            enrolled_by AS officer, enrolled_at AS "enrolledAt",
            enrollment_recorded_at AS "recordedAt",
            EXISTS (SELECT FROM review_reasons r WHERE r.beneficiary_id = beneficiaries.id
                       AND r.reason = 'outside_target_area') AS outside
       FROM beneficiaries
      WHERE id = $1 AND enrolled_at IS NOT NULL AND duplicates_checked_at IS NULL`,
    [id],
  );
  const [seen] = rows;
  if (seen === undefined) return;
  const around = await pool.query<{ token: string }>(
    `SELECT full_name_token AS token FROM beneficiaries
      WHERE country = $1 AND enrolled_cell = ANY($2::text[]) AND id <> $3 ORDER BY id`,
    [seen.country, gridDisk(seen.cell, 1), id],
  );
  const near = around.rows.map(({ token }) => token);
  const sameId = await vault.equal(seen.nationalId);
  const scores = new Map<string, number>();
  let complete = true;
  // At least once, also without any neighbour: the vault looks further than that.
  for (let from = 0; from === 0 || from < near.length; from += NEAR_AT_ONCE) {
    const found = await vault.similar(seen.name, near.slice(from, from + NEAR_AT_ONCE));
    for (const { token, score } of found.similar) scores.set(token, score);
    complete &&= found.complete;
  }
  const samePoint = await atSamePoint({ pool, vault }, id, seen);
  await withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, id, true);
    const { rowCount } = await client.query(
      `UPDATE beneficiaries SET duplicates_checked_at = now()
        WHERE id = $1 AND duplicates_checked_at IS NULL`,
      [id],
    );
    if (rowCount === 0) return;
    const others = await client.query<{ id: string; name: string; same: boolean }>(
      `SELECT id, full_name_token AS name, coalesce(national_id_token = ANY($2::text[]), false) AS same
         FROM beneficiaries
        WHERE id <> $1 AND (national_id_token = ANY($2::text[]) OR full_name_token = ANY($3::text[]))
        ORDER BY id`,
      [id, sameId, [...scores.keys()]],
    );
    const candidates = others.rows.flatMap((other): Candidate[] => {
      const score = scores.get(other.name);
      return [
        ...(other.same ? [{ id: other.id, why: "same_national_id", score: null } as const] : []),
        ...(score === undefined ? [] : [{ id: other.id, why: "similar", score } as const]),
      ];
    });
    const doubts = candidates.map((candidate): Doubt => {
      const subject = candidate.id;
      if (candidate.why === "same_national_id") {
        return { to: "flagged", name: "same_national_id", subject };
      }
      return (candidate.score ?? 0) >= FLAG_FROM
        ? { to: "flagged", name: "likely_duplicate", subject }
        : { to: "on_hold", name: "possible_duplicate", subject };
    });
    await enqueueAll(client, [
      prepare(
        BeneficiaryEnrolledV2,
        createEvent(BeneficiaryEnrolledV2, {
          producer: "registry-svc",
          trace_id: eventTraceId(),
          aggregate_id: id,
          aggregate_version: person.version,
          payload: {
            beneficiary_id: id,
            programme_id: person.programmeId,
            country: seen.country,
            officer_id: seen.officer,
            enrolled_at: seen.enrolledAt.toISOString(),
            recorded_at: seen.recordedAt?.toISOString() ?? null,
            outside_area: seen.outside,
            same_point: samePoint,
          },
        }),
      ),
    ]);
    if (!complete) doubts.push({ to: "on_hold", name: "too_many_alike", subject: "" });
    await keep(client, person, candidates, doubts);
  });
}

/** Whom the same officer enrolled at exactly this point. Homes have a place each (§9.4). */
async function atSamePoint(
  { pool, vault }: Stores,
  id: string,
  { officer, cell, place }: { officer: string; cell: string; place: string },
): Promise<string[]> {
  const { rows } = await pool.query<{ id: string; place: string }>(
    `SELECT id, enrolled_location_token AS place FROM beneficiaries
      WHERE enrolled_by = $1 AND enrolled_cell = $2 AND id <> $3
      ORDER BY enrolled_at DESC LIMIT 500`,
    [officer, cell, id],
  );
  if (rows.length === 0) return [];
  const same = new Set(
    await vault.samePlace(
      place,
      rows.map((row) => row.place),
    ),
  );
  return rows.filter((row) => same.has(row.place)).map((row) => row.id);
}

/** Looks who else is or was paid on a number, and how much its agent does. */
export async function checkNumber({ pool, vault }: Stores, instrumentId: string): Promise<void> {
  const { rows } = await pool.query<{
    person: string;
    token: string;
    agent: string;
    nameScore: number | null;
    simSwappedAt: Date | null;
    createdAt: Date;
  }>(
    `SELECT beneficiary_id AS person, number_token AS token, agent_id AS agent,
            name_score AS "nameScore", sim_swapped_at AS "simSwappedAt", created_at AS "createdAt"
       FROM payout_instruments
      WHERE id = $1 AND sharing_checked_at IS NULL`,
    [instrumentId],
  );
  const [seen] = rows;
  if (seen === undefined) return;
  const equal = await vault.equal(seen.token);
  await withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, seen.person, true);
    const { rowCount } = await client.query(
      `UPDATE payout_instruments SET sharing_checked_at = now()
        WHERE id = $1 AND sharing_checked_at IS NULL`,
      [instrumentId],
    );
    if (rowCount === 0) return;
    // One account number can be two people's, at two banks.
    const others = await client.query<{ id: string }>(
      `SELECT DISTINCT o.beneficiary_id AS id
         FROM payout_instruments o JOIN payout_instruments i ON i.id = $1
        WHERE o.number_token = ANY($2::text[]) AND o.beneficiary_id <> i.beneficiary_id
          AND o.bank_code IS NOT DISTINCT FROM i.bank_code`,
      [instrumentId, equal],
    );
    const busy = await client.query<{ agent: string; people: number }>(
      `SELECT i.agent_id AS agent, count(DISTINCT o.beneficiary_id)::integer AS people
         FROM payout_instruments i JOIN payout_instruments o ON o.agent_id = i.agent_id
          AND o.created_at > i.created_at - interval '1 day' AND o.created_at <= i.created_at
        WHERE i.id = $1 GROUP BY i.agent_id`,
      [instrumentId],
    );
    const candidates = others.rows.map(({ id }): Candidate => ({
      id,
      why: "same_number",
      score: null,
    }));
    await enqueueAll(client, [
      prepare(
        PayoutNumberRegisteredV1,
        createEvent(PayoutNumberRegisteredV1, {
          producer: "registry-svc",
          trace_id: eventTraceId(),
          aggregate_id: person.id,
          aggregate_version: person.version,
          payload: {
            instrument_id: instrumentId,
            beneficiary_id: person.id,
            programme_id: person.programmeId,
            country: person.country,
            agent_id: seen.agent,
            registered_at: seen.createdAt.toISOString(),
            name_score: seen.nameScore,
            sim_swapped_at: seen.simSwappedAt?.toISOString() ?? null,
            shared_with: candidates.map(({ id }) => id).slice(0, 500),
          },
        }),
      ),
    ]);
    const doubts: Doubt[] = [];
    if (candidates.length >= MOST_PER_NUMBER) {
      doubts.push({ to: "flagged", name: "number_shared_by_many", subject: instrumentId });
    } else if (candidates.length > 0) {
      doubts.push({ to: "on_hold", name: "number_shared", subject: instrumentId });
    }
    const [agent] = busy.rows;
    if (agent !== undefined && agent.people > MOST_PER_AGENT_AND_DAY) {
      doubts.push({ to: "flagged", name: "agent_unusually_busy", subject: agent.agent });
    }
    await keep(client, person, candidates, doubts);
  });
}

/** Nobody goes on before it was looked: without vault-svc, that is later. */
export async function requireLookedFor(db: Queryable, id: string): Promise<void> {
  const { rows } = await db.query(
    `SELECT FROM beneficiaries b
      WHERE b.id = $1 AND (b.duplicates_checked_at IS NULL OR EXISTS (
        SELECT FROM payout_instruments i
         WHERE i.beneficiary_id = b.id AND i.active AND i.sharing_checked_at IS NULL))`,
    [id],
  );
  if (rows.length > 0) {
    throw new HttpProblem(
      409,
      "duplicates_not_checked",
      "Not looked for duplicates yet: try soon.",
    );
  }
}

/** Does a check now. If it fails, `checkWaiting` does it later. */
export async function tryNow(check: Promise<void>, logger: Logger): Promise<void> {
  await check.catch((error: unknown) => {
    logger.warn({ err: error }, "could not look for duplicates yet; will try again");
  });
}

/** Every check that could not be done at once. */
export async function checkWaiting(stores: Stores, logger: Logger): Promise<void> {
  const { pool } = stores;
  const people = await pool.query<{ id: string }>(
    `SELECT id FROM beneficiaries WHERE duplicates_checked_at IS NULL AND enrolled_at IS NOT NULL
      ORDER BY enrolled_at LIMIT 200`,
  );
  for (const { id } of people.rows) await tryNow(checkPerson(stores, id), logger);
  const numbers = await pool.query<{ id: string }>(
    `SELECT id FROM payout_instruments WHERE sharing_checked_at IS NULL AND active
      ORDER BY created_at LIMIT 200`,
  );
  for (const { id } of numbers.rows) await tryNow(checkNumber(stores, id), logger);
}

export interface FoundDuplicate extends Candidate {
  programmeId: string;
  status: Beneficiary["status"];
  foundAt: Date;
}
/** Who may be the same person, whoever of the two came first. */
export async function duplicatesOf(db: Queryable, id: string): Promise<FoundDuplicate[]> {
  const { rows } = await db.query<FoundDuplicate>(
    `SELECT b.id, b.programme_id AS "programmeId", b.status, d.why, max(d.score) AS score,
            min(d.found_at) AS "foundAt"
       FROM (SELECT other_id AS id, why, score, found_at FROM duplicate_candidates
              WHERE beneficiary_id = $1
             UNION ALL
             SELECT beneficiary_id, why, score, found_at FROM duplicate_candidates
              WHERE other_id = $1) d JOIN beneficiaries b USING (id)
      GROUP BY b.id, d.why ORDER BY score DESC NULLS FIRST, b.id, d.why`,
    [id],
  );
  return rows;
}
