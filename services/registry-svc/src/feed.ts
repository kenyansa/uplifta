// What a phone is told when it asks (§9.3 down): its officer's programmes and
// areas, how the people they counted and enrolled are doing, and what became
// of the records they sent. All by a cursor that the phone keeps.
//
// The feed is read in the order of the transactions that wrote it, and only
// up to the oldest one still open: a row committed later always comes after
// the cursor, never before it, so nothing is missed.
import { inScope, type UserPrincipal } from "@uplifta/auth";
import type { Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { NEEDS_CORRECTION, type Status } from "./lifecycle.ts";
import { TEMPLATES, type Template } from "./programmes.ts";

/** The records' form the app has to know. A newer app can read an older one. */
export const RECORD_FORM = 1;

const CURSOR = /^(\d+)\.(\d+)$/;
export const isCursor = (text: string): boolean => CURSOR.test(text);

export interface AssignedProgramme {
  id: string;
  name: string;
  country: string;
  template: Template;
  censusRequired: boolean;
  announced: boolean;
  areas: { id: string; name: string }[];
}
export interface PersonState {
  beneficiaryId: string;
  status: Status;
  /** Somebody asked the officer to put something right. */
  needsCorrection: boolean;
  version: number;
}
export interface RecordState {
  recordId: string;
  kind: "household" | "enrollment";
  programmeId: string;
  beneficiaryId: string;
  /** The last change applied. */
  revision: number;
  /** Its id, to fetch it on another phone of theirs. Null: none applied yet. */
  revisionId: string | null;
  /** Each change this phone or another of theirs sent, and what became of it. */
  changes: {
    revisionId: string;
    deviceId: string;
    state: "received" | "applied" | "held" | "discarded";
    holdReason: string | null;
    problem: string | null;
  }[];
}
export interface Changes {
  /** All programmes the officer works in, if any of them changed. */
  programmes: AssignedProgramme[] | null;
  people: PersonState[];
  records: RecordState[];
  cursor: string;
  /** Ask again at once: there is more. */
  more: boolean;
}

/** One page of what changed for this officer since the cursor. */
export async function changesFor(
  db: Queryable,
  officer: UserPrincipal,
  cursor: string | undefined,
  limit = 500,
): Promise<Changes> {
  const at = CURSOR.exec(cursor ?? "0.0");
  if (at === null) throw new HttpProblem(400, "bad_cursor");
  const [, txid = "0", position = "0"] = at;
  const { rows } = await db.query<{
    txid: string;
    position: string;
    topic: string;
    subject: string;
  }>(
    `SELECT txid::text, position::text, topic, subject FROM sync_feed
      WHERE (txid, position) > ($1::xid8, $2::bigint)
        AND txid < pg_snapshot_xmin(pg_current_snapshot())
        AND (officer_id IS NULL OR officer_id = $3)
      ORDER BY txid, position LIMIT $4`,
    [txid, position, officer.id, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const of = (topic: string) => [
    ...new Set(page.filter((r) => r.topic === topic).map((r) => r.subject)),
  ];
  const first = cursor === undefined;
  return {
    programmes: first || of("programme").length > 0 ? await assignments(db, officer) : null,
    people: await people(db, of("person")),
    records: await records(db, officer.id, of("record")),
    cursor: last === undefined ? `${txid}.${position}` : `${last.txid}.${last.position}`,
    more: rows.length > limit,
  };
}

async function assignments(db: Queryable, officer: UserPrincipal): Promise<AssignedProgramme[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    country: string;
    template: Template;
    announced: boolean;
    areas: { id: string; name: string }[];
  }>(
    `SELECT p.id, p.name, p.country, p.template, p.announced_at IS NOT NULL AS announced,
            coalesce(json_agg(json_build_object('id', a.id, 'name', a.name) ORDER BY a.name)
                     FILTER (WHERE a.id IS NOT NULL), '[]') AS areas
       FROM programmes p LEFT JOIN programme_areas a ON a.programme_id = p.id
      -- Whether money can reach it yet or not: a census comes first.
      GROUP BY p.id ORDER BY p.name`,
  );
  return rows
    .filter(({ id, country }) => inScope(officer, { country, programmeId: id }))
    .map((row) => ({ ...row, censusRequired: TEMPLATES[row.template].censusRequired }));
}

async function people(db: Queryable, ids: readonly string[]): Promise<PersonState[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.query<PersonState>(
    `SELECT b.id AS "beneficiaryId", b.status, b.version,
            EXISTS (SELECT FROM review_reasons r WHERE r.beneficiary_id = b.id
                       AND r.reason = $2 AND r.closed_at IS NULL) AS "needsCorrection"
       FROM beneficiaries b WHERE b.id = ANY($1::uuid[]) ORDER BY b.id`,
    [ids, NEEDS_CORRECTION],
  );
  return rows;
}

async function records(db: Queryable, officer: string, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const { rows } = await db.query<RecordState>(
    `SELECT f.id AS "recordId", f.kind, f.programme_id AS "programmeId",
            f.beneficiary_id AS "beneficiaryId", f.revision,
            (SELECT id FROM record_revisions WHERE record_id = f.id AND revision = f.revision)
              AS "revisionId",
            (SELECT json_agg(json_build_object('revisionId', r.id, 'deviceId', r.device_id,
                    'state', r.state, 'holdReason', r.hold_reason, 'problem', r.problem)
                    ORDER BY r.received_at, r.id)
               FROM record_revisions r WHERE r.record_id = f.id) AS changes
       FROM field_records f WHERE f.id = ANY($1::uuid[]) AND f.officer_id = $2 ORDER BY f.id`,
    [ids, officer],
  );
  return rows;
}

/** An officer's own record, as last applied, for another phone of theirs. Until it is verified. */
export async function ownRecord(
  db: Queryable,
  officer: string,
  revisionId: string,
): Promise<{ payloadToken: string; recordId: string }> {
  const { rows } = await db.query<{ payloadToken: string; recordId: string }>(
    `SELECT r.payload_token AS "payloadToken", r.record_id AS "recordId"
       FROM record_revisions r
       JOIN field_records f ON f.id = r.record_id AND f.revision = r.revision
       JOIN beneficiaries b ON b.id = f.beneficiary_id
      WHERE r.id = $1 AND f.officer_id = $2 AND r.state = 'applied' AND b.verified_by IS NULL
        AND b.status IN ('censused', 'enrolled', 'flagged', 'on_hold')`,
    [revisionId, officer],
  );
  // Verified, someone else's or out of date: none of it is for a phone any more.
  if (rows[0] === undefined) throw new HttpProblem(404, "record_not_found");
  return rows[0];
}
