// Target areas and the census (§9.2 KYB-1).
import { recordAudit } from "@uplifta/audit-client";

import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { cellToParent, getResolution, isValidCell, latLngToCell } from "h3-js";
import { announceChange, beneficiaryById, findBeneficiary, type Beneficiary } from "./lifecycle.ts";
import { programmeById, unlessTaken, type Actor } from "./programmes.ts";
import type { Vault } from "./vault.ts";

/** About a tenth of a square kilometre: also what duplicates are looked for by (KYB-5). */
export const CELL_RESOLUTION = 9;
/** An area can be drawn with larger cells, down to about 250 square kilometres each. */
const LARGEST_RESOLUTION = 5;

export const isAreaCell = (cell: string): boolean =>
  isValidCell(cell) &&
  getResolution(cell) >= LARGEST_RESOLUTION &&
  getResolution(cell) <= CELL_RESOLUTION;

/** The cell of a place written as `-0.0607,34.2881`. The vault has checked it by now. */
export function cellOf(place: string): string {
  const [lat = NaN, lng = NaN] = place.split(",").map(Number);
  return latLngToCell(lat, lng, CELL_RESOLUTION);
}

export interface Area {
  id: string;
  programmeId: string;
  name: string;
  cells: string[];
}
const AREA = `id, programme_id AS "programmeId", name, cells`;

export async function areas(db: Queryable, programmeId: string): Promise<Area[]> {
  const { rows } = await db.query<Area>(
    `SELECT ${AREA} FROM programme_areas WHERE programme_id = $1 ORDER BY created_at, id`,
    [programmeId],
  );
  return rows;
}

/** The target area a cell is in, or null. */
export async function areaAround(
  db: Queryable,
  programmeId: string,
  cell: string,
): Promise<string | null> {
  const around = [];
  for (let size = CELL_RESOLUTION; size >= LARGEST_RESOLUTION; size--) {
    around.push(cellToParent(cell, size));
  }
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM programme_areas WHERE programme_id = $1 AND cells && $2::text[]
      ORDER BY created_at, id LIMIT 1`,
    [programmeId, around],
  );
  return rows[0]?.id ?? null;
}

/** Safe to repeat with one id. */
export async function addArea(
  pool: Pool,
  area: Area,
  actor: Actor,
): Promise<{ area: Area; created: boolean }> {
  const cells = [...new Set(area.cells)].sort();
  return unlessTaken(
    withTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        `INSERT INTO programme_areas (id, programme_id, name, cells) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [area.id, area.programmeId, area.name, cells],
      );
      if (rowCount === 0) {
        const { rows } = await client.query<Area>(
          `SELECT ${AREA} FROM programme_areas WHERE id = $1`,
          [area.id],
        );
        const [known] = rows;
        const same =
          known?.programmeId === area.programmeId &&
          known.name === area.name &&
          known.cells.join() === cells.join();
        if (!same) throw new HttpProblem(409, "area_conflict", "This id is another area's.");
        return { area: known, created: false };
      }
      const after = { ...area, cells };
      await recordAudit(client, {
        producer: "registry-svc",
        actor,
        action: "programme_area.created",
        target: { type: "programme_area", id: area.id },
        before: null,
        after,
      });
      return { area: after, created: true };
    }),
  );
}

export interface Consent {
  language: string;
  method: "signature" | "audio";
  statement: string;
  evidenceSha256: string;
  givenAt: Date;
}

export async function recordConsent(
  client: Queryable,
  beneficiaryId: string,
  consent: Consent,
  by: string,
): Promise<void> {
  await client.query(
    `INSERT INTO consents (beneficiary_id, language, method, statement, evidence_sha256, given_at,
                           recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      beneficiaryId,
      consent.language,
      consent.method,
      consent.statement,
      consent.evidenceSha256,
      consent.givenAt,
      by,
    ],
  );
}

export interface NewHousehold {
  id: string;
  programmeId: string;
  /** Who is paid for this household. */
  beneficiaryId: string;
  fullName: string;
  language: string;
  place: string;
  members: number;
  consent: Consent;
}

/** Counts a household, and whoever would be paid for it. Safe to repeat with one id. */
export async function countHousehold(
  { pool, vault }: { pool: Pool; vault: Vault },
  household: NewHousehold,
  officer: string,
): Promise<{ beneficiary: Beneficiary; created: boolean }> {
  const { id, programmeId, beneficiaryId, fullName, language, place, members, consent } = household;
  const { country } = await programmeById(pool, programmeId);
  const [locationToken = "", nameToken = ""] = await vault.tokenise(id, country, [
    { kind: "gps", value: place },
    { kind: "full_name", value: fullName },
  ]);
  const cell = cellOf(place);
  return withTransaction(pool, async (client) => {
    // Under lock, so that nobody announces it while we look.
    await client.query("SELECT FROM programmes WHERE id = $1 FOR SHARE", [programmeId]);
    const { announcedAt } = await programmeById(client, programmeId);
    const { rowCount } = await client.query(
      `INSERT INTO households (id, programme_id, country, location_token, cell, area_id, members,
                               after_announcement, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING`,
      [
        id,
        programmeId,
        country,
        locationToken,
        cell,
        await areaAround(client, programmeId, cell),
        members,
        announcedAt !== null,
        officer,
      ],
    );
    const known = await findBeneficiary(client, beneficiaryId);
    if (rowCount === 0 || known !== undefined) {
      if (known?.householdId !== id || known.recordedBy !== officer) {
        throw new HttpProblem(409, "household_conflict", "This id is another household's.");
      }
      return { beneficiary: known, created: false };
    }
    await client.query(
      `INSERT INTO beneficiaries (id, programme_id, country, status, language, full_name_token,
                                  household_id)
       VALUES ($1, $2, $3, 'censused', $4, $5, $6)`,
      [beneficiaryId, programmeId, country, language, nameToken, id],
    );
    await recordConsent(client, beneficiaryId, consent, officer);
    const beneficiary = await beneficiaryById(client, beneficiaryId);
    await announceChange(client, null, beneficiary, {
      actor: { type: "user", id: officer },
      action: "beneficiary.censused",
    });
    return { beneficiary, created: true };
  });
}
