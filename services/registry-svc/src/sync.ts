// Records coming up from officers' phones (§9.3). Each change of a record is
// signed by its phone, numbered by it, and named by an id of its own, so a
// batch cut off halfway is sent again and nothing happens twice. A change is
// applied only on top of the revision it was made from. Whatever cannot be
// applied, a person decides about: a clash with another change, a phone that
// was revoked, a refusal, a correction that came too late. Nothing is lost.
import { recordAudit } from "@uplifta/audit-client";
import { inScope, type UserPrincipal } from "@uplifta/auth";
import { sha256Hex, uuidV7String } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { HttpProblem } from "@uplifta/service";
import { z } from "zod";
import { correctEnrollment, correctHousehold } from "./corrections.ts";
import { deviceOf, isSignedBy, sha256Of, type Device } from "./devices.ts";
import { enroll } from "./enrollment.ts";
import { linkFiles } from "./field-files.ts";
import { consentFrom, enrollmentBody, householdBody } from "./kyb-routes.ts";
import { countHousehold } from "./places.ts";
import { programmeById } from "./programmes.ts";
import type { Vault } from "./vault.ts";

export interface Stores {
  pool: Pool;
  vault: Vault;
  logger: Logger;
}

const keptFile = z.strictObject({
  id: uuidV7String,
  type: z.string().min(3).max(100),
  bytes: z.number().int().min(1),
  sha256: sha256Hex,
});
const common = {
  programme_id: uuidV7String,
  recorded_at: z.iso.datetime(),
  evidence: keptFile.nullable(),
  photo: keptFile.nullable(),
  gps_accuracy: z.number().min(0).max(100_000),
};
/** A record as the phone keeps it (apps/field-app/src/records.ts). */
export const fieldRecord = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("household"), ...common, body: householdBody }),
  z.strictObject({ kind: z.literal("enrollment"), ...common, body: enrollmentBody }),
]);
export type FieldRecord = z.output<typeof fieldRecord>;
const recordIdOf = (record: FieldRecord) =>
  record.kind === "household" ? record.body.household_id : record.body.enrollment_id;

export const HOLD_REASONS = ["conflict", "quarantined", "refused", "late_correction"] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export type Outcome =
  | { revisionId: string; outcome: "applied"; revision: number }
  | { revisionId: string; outcome: "held"; holdReason: HoldReason; problem: string | null }
  | { revisionId: string; outcome: "discarded" }
  /** Not kept: the phone keeps it, and shows why. */
  | { revisionId: string; outcome: "refused"; problem: string }
  /** Nothing decided: send it again later. */
  | { revisionId: string; outcome: "retry" };

export interface UploadItem {
  revisionId: string;
  recordId: string;
  seq: number;
  baseRevision: number;
  payload: string;
  signature: string;
}

interface Revision {
  id: string;
  recordId: string;
  deviceId: string;
  seq: number;
  officerId: string;
  baseRevision: number;
  revision: number | null;
  payloadSha256: string;
  payloadToken: string;
  recordedAtOurs: Date;
  state: "received" | "applied" | "held" | "discarded";
  holdReason: HoldReason | null;
  problem: string | null;
}
const REVISION = `id, record_id AS "recordId", device_id AS "deviceId", seq::int AS seq,
  officer_id AS "officerId", base_revision AS "baseRevision", revision,
  payload_sha256 AS "payloadSha256", payload_token AS "payloadToken",
  recorded_at_ours AS "recordedAtOurs", state, hold_reason AS "holdReason", problem`;

async function findRevision(db: Queryable, id: string, lock = false) {
  const { rows } = await db.query<Revision>(
    `SELECT ${REVISION} FROM record_revisions WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [id],
  );
  return rows[0];
}

const outcomeOf = (revision: Revision): Outcome => {
  const revisionId = revision.id;
  switch (revision.state) {
    case "applied":
      return { revisionId, outcome: "applied", revision: revision.revision ?? 0 };
    case "held":
      return {
        revisionId,
        outcome: "held",
        holdReason: revision.holdReason ?? "refused",
        problem: revision.problem,
      };
    case "discarded":
      return { revisionId, outcome: "discarded" };
    case "received":
      return { revisionId, outcome: "retry" };
  }
};

/** A refusal of ours is a person's to look at. Anything else may pass: try again. */
const isRefusal = (error: unknown): error is HttpProblem =>
  error instanceof HttpProblem && error.status >= 400 && error.status < 500 && error.status !== 429;

/** Takes a batch from a phone, in the order the phone numbered it. */
export async function receive(
  stores: Stores,
  officer: UserPrincipal,
  upload: { deviceId: string; deviceTime: Date; items: readonly UploadItem[] },
): Promise<Outcome[]> {
  const { pool } = stores;
  const device = await deviceOf(pool, upload.deviceId, officer.id);
  const clockAheadMs = upload.deviceTime.getTime() - Date.now();
  await pool.query("UPDATE devices SET clock_ahead_ms = $2, last_seen_at = now() WHERE id = $1", [
    device.id,
    clockAheadMs,
  ]);
  const outcomes: Outcome[] = [];
  const items = [...upload.items].sort((a, b) => a.seq - b.seq);
  for (const [n, item] of items.entries()) {
    try {
      outcomes.push(await receiveOne(stores, officer, { ...device, clockAheadMs }, item));
    } catch (error) {
      stores.logger.warn({ err: error, revision_id: item.revisionId }, "a record must come again");
      // The rest after it too: their numbers say in which order they were made.
      for (const later of items.slice(n)) {
        outcomes.push({ revisionId: later.revisionId, outcome: "retry" });
      }
      break;
    }
  }
  return outcomes;
}

async function receiveOne(
  stores: Stores,
  officer: UserPrincipal,
  device: Device,
  item: UploadItem,
): Promise<Outcome> {
  const { pool, vault } = stores;
  const { revisionId } = item;
  const refused = (problem: string): Outcome => ({ revisionId, outcome: "refused", problem });
  if (!isSignedBy(device, { deviceId: device.id, ...item }, item.signature)) {
    return refused("bad_signature");
  }
  const sha256 = sha256Of(item.payload);
  const known = await findRevision(pool, revisionId);
  if (known !== undefined) {
    const same =
      known.deviceId === device.id && known.seq === item.seq && known.payloadSha256 === sha256;
    if (!same) return refused("revision_id_reused");
    return known.state === "received" ? proceed(stores, known) : outcomeOf(known);
  }
  if (item.seq <= device.lastSeq) return refused("seq_reused");

  let record: FieldRecord;
  try {
    record = fieldRecord.parse(JSON.parse(item.payload));
  } catch {
    return refused("invalid_record");
  }
  if (recordIdOf(record) !== item.recordId) return refused("record_mismatch");
  const programme = await programmeById(pool, record.programme_id).catch(() => undefined);
  if (programme === undefined) return refused("programme_not_found");
  if (!inScope(officer, { country: programme.country, programmeId: programme.id })) {
    return refused("out_of_scope");
  }

  // Kept by the vault first: whatever happens next, it is not lost.
  const bytes = Buffer.from(item.payload);
  const stored = await vault.startFile({
    requestId: revisionId,
    country: programme.country,
    kind: "record",
    contentType: "application/json",
    size: bytes.length,
    sha256,
  });
  if (!stored.complete) await vault.putPart(stored.token, 0, bytes);

  const recordedAt = new Date(record.recorded_at);
  const created = await withTransaction(pool, async (client): Promise<Outcome | Revision> => {
    await client.query(
      `INSERT INTO field_records (id, kind, programme_id, beneficiary_id, officer_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [item.recordId, record.kind, record.programme_id, record.body.beneficiary_id, officer.id],
    );
    const { rows } = await client.query<{
      kind: string;
      programmeId: string;
      beneficiaryId: string;
      officerId: string;
      revision: number;
      applying: string | null;
    }>(
      `SELECT kind, programme_id AS "programmeId", beneficiary_id AS "beneficiaryId",
              officer_id AS "officerId", revision, applying
         FROM field_records WHERE id = $1 FOR UPDATE`,
      [item.recordId],
    );
    const [current] = rows;
    if (
      current?.kind !== record.kind ||
      current.programmeId !== record.programme_id ||
      current.beneficiaryId !== record.body.beneficiary_id
    ) {
      return refused("record_mismatch");
    }
    // Another change of it is being applied: this one waits its turn.
    if (current.applying !== null) return { revisionId, outcome: "retry" };
    const { rowCount } = await client.query(
      "UPDATE devices SET last_seq = $2 WHERE id = $1 AND last_seq < $2",
      [device.id, item.seq],
    );
    if (rowCount !== 1) return refused("seq_reused");

    const hold: { reason: HoldReason; problem: string } | undefined =
      device.status === "revoked"
        ? { reason: "quarantined", problem: "device_revoked" }
        : current.officerId !== officer.id
          ? { reason: "conflict", problem: "another_officers_record" }
          : item.baseRevision !== current.revision
            ? { reason: "conflict", problem: "made_from_an_older_revision" }
            : undefined;
    await client.query(
      `INSERT INTO record_revisions
         (id, record_id, device_id, seq, officer_id, base_revision, payload_sha256, payload_token,
          signature, recorded_at, recorded_at_ours, state, hold_reason, problem)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        revisionId,
        item.recordId,
        device.id,
        item.seq,
        officer.id,
        item.baseRevision,
        sha256,
        stored.token,
        item.signature,
        recordedAt,
        new Date(recordedAt.getTime() - device.clockAheadMs),
        hold === undefined ? "received" : "held",
        hold?.reason ?? null,
        hold?.problem ?? null,
      ],
    );
    for (const [role, file] of [
      ["photo", record.photo],
      ["consent_evidence", record.evidence],
    ] as const) {
      if (file === null) continue;
      await client.query(
        "INSERT INTO record_files (revision_id, role, file_id, sha256) VALUES ($1, $2, $3, $4)",
        [revisionId, role, file.id, file.sha256],
      );
    }
    if (hold === undefined) {
      await client.query(
        "UPDATE field_records SET applying = $2, applying_since = now() WHERE id = $1",
        [item.recordId, revisionId],
      );
    } else {
      await recordAudit(client, {
        producer: "registry-svc",
        actor: { type: "user", id: officer.id },
        action: "field_record.held",
        target: { type: "field_record", id: item.recordId },
        before: null,
        after: { revision_id: revisionId, hold_reason: hold.reason, problem: hold.problem },
      });
    }
    const revision = await findRevision(client, revisionId);
    if (revision === undefined) throw new Error("the revision was not kept");
    return revision;
  });
  if ("outcome" in created) return created;
  return created.state === "received" ? proceed(stores, created) : outcomeOf(created);
}

/** Applies a change that has its record to itself, and says how that went. */
async function proceed(stores: Stores, revision: Revision): Promise<Outcome> {
  const { pool, vault } = stores;
  const { rows } = await pool.query<{ revision: number; applying: string | null }>(
    "SELECT revision, applying FROM field_records WHERE id = $1",
    [revision.recordId],
  );
  // Somebody else's turn, which ends by itself (finishReceived).
  if (rows[0]?.applying !== revision.id) return { revisionId: revision.id, outcome: "retry" };
  const record = fieldRecord.parse(
    JSON.parse(
      (
        await vault.readFile(revision.payloadToken, `Apply change ${revision.id} from a phone`)
      ).toString("utf8"),
    ),
  );
  try {
    await apply(stores, record, rows[0].revision === 0, revision);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE record_revisions SET state = 'held', hold_reason = $2, problem = $3
          WHERE id = $1 AND state = 'received'`,
        [revision.id, error.code === "not_correctable" ? "late_correction" : "refused", error.code],
      );
      await client.query(
        "UPDATE field_records SET applying = NULL, applying_since = NULL WHERE id = $1 AND applying = $2",
        [revision.recordId, revision.id],
      );
    });
    const held = await findRevision(pool, revision.id);
    return held === undefined ? { revisionId: revision.id, outcome: "retry" } : outcomeOf(held);
  }
  await withTransaction(pool, async (client) => {
    const { rows: done } = await client.query<{ revision: number }>(
      `UPDATE field_records SET revision = revision + 1, applying = NULL, applying_since = NULL
        WHERE id = $1 AND applying = $2 RETURNING revision`,
      [revision.recordId, revision.id],
    );
    if (done[0] === undefined) return;
    await client.query(
      "UPDATE record_revisions SET state = 'applied', revision = $2 WHERE id = $1",
      [revision.id, done[0].revision],
    );
  });
  await linkFiles(stores, { revisionId: revision.id });
  const applied = await findRevision(pool, revision.id);
  return applied === undefined ? { revisionId: revision.id, outcome: "retry" } : outcomeOf(applied);
}

/** The record's first revision makes it; any later one corrects it. Safe to repeat. */
async function apply(stores: Stores, record: FieldRecord, first: boolean, revision: Revision) {
  const officer = revision.officerId;
  // The phone's clock may be ahead or behind: the consent was given when the record says.
  const consent = (given: Parameters<typeof consentFrom>[0]) =>
    consentFrom({
      ...given,
      given_at: new Date(
        new Date(given.given_at).getTime() -
          (new Date(record.recorded_at).getTime() - revision.recordedAtOurs.getTime()),
      ).toISOString(),
    });
  const { body } = record;
  if (record.kind === "household") {
    const household = record.body;
    if (first) {
      await countHousehold(
        stores,
        {
          id: household.household_id,
          programmeId: record.programme_id,
          beneficiaryId: household.beneficiary_id,
          fullName: household.full_name,
          language: household.language,
          place: household.gps,
          members: household.members,
          consent: consent(household.consent),
        },
        officer,
      );
    } else {
      await correctHousehold(
        stores,
        {
          revisionId: revision.id,
          householdId: household.household_id,
          beneficiaryId: household.beneficiary_id,
          fullName: household.full_name,
          language: household.language,
          place: household.gps,
          members: household.members,
        },
        officer,
      );
    }
    return;
  }
  const enrollment = record.body;
  if (first) {
    await enroll(
      stores,
      {
        id: enrollment.enrollment_id,
        programmeId: record.programme_id,
        beneficiaryId: body.beneficiary_id,
        fullName: enrollment.full_name,
        nationalId: enrollment.national_id,
        dateOfBirth: enrollment.date_of_birth,
        place: enrollment.gps,
        language: enrollment.language,
        consent: enrollment.consent && consent(enrollment.consent),
        recordedAt: revision.recordedAtOurs,
      },
      officer,
    );
  } else {
    await correctEnrollment(
      stores,
      {
        revisionId: revision.id,
        enrollmentId: enrollment.enrollment_id,
        beneficiaryId: body.beneficiary_id,
        fullName: enrollment.full_name,
        nationalId: enrollment.national_id,
        dateOfBirth: enrollment.date_of_birth,
        place: enrollment.gps,
        language: enrollment.language,
      },
      officer,
    );
  }
}

/** Changes left halfway, by a crash or a phone that went away. Applied by the service itself. */
export async function finishReceived(stores: Stores, olderThanMs = 60_000): Promise<number> {
  const { rows } = await stores.pool.query<{ id: string }>(
    `SELECT r.id FROM record_revisions r JOIN field_records f ON f.applying = r.id
      WHERE r.state = 'received' AND f.applying_since < now() - make_interval(secs => $1 / 1000.0)
      ORDER BY r.received_at LIMIT 50`,
    [olderThanMs],
  );
  let done = 0;
  for (const { id } of rows) {
    const revision = await findRevision(stores.pool, id);
    if (revision === undefined) continue;
    const outcome = await proceed(stores, revision);
    if (outcome.outcome !== "retry") done++;
  }
  return done;
}

// ── What people decide about a change that was held ──────────────────────────

export interface HeldRevision {
  id: string;
  recordId: string;
  kind: "household" | "enrollment";
  programmeId: string;
  beneficiaryId: string;
  deviceId: string;
  officerId: string;
  baseRevision: number;
  currentRevision: number;
  holdReason: HoldReason;
  problem: string | null;
  recordedAt: Date;
  receivedAt: Date;
}

export async function heldRevisions(
  db: Queryable,
  { programmeId, after, limit }: { programmeId: string; after?: string | undefined; limit: number },
): Promise<{ held: HeldRevision[]; next: string | null }> {
  const { rows } = await db.query<HeldRevision>(
    `SELECT r.id, r.record_id AS "recordId", f.kind, f.programme_id AS "programmeId",
            f.beneficiary_id AS "beneficiaryId", r.device_id AS "deviceId",
            r.officer_id AS "officerId", r.base_revision AS "baseRevision",
            f.revision AS "currentRevision", r.hold_reason AS "holdReason", r.problem,
            r.recorded_at_ours AS "recordedAt", r.received_at AS "receivedAt"
       FROM record_revisions r JOIN field_records f ON f.id = r.record_id
      WHERE r.state = 'held' AND f.programme_id = $1 AND ($2::uuid IS NULL OR r.id > $2)
      ORDER BY r.id LIMIT $3`,
    [programmeId, after ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  return { held: page, next: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
}

/** Who decides about a held change. Never whoever sent it. */
export const HELD_DECIDERS = {
  quarantined: ["risk_analyst"],
  conflict: ["verifier", "programme_manager", "risk_analyst"],
  refused: ["verifier", "programme_manager", "risk_analyst"],
  late_correction: ["verifier", "programme_manager", "risk_analyst"],
} as const satisfies Record<HoldReason, readonly string[]>;

/**
 * Applies a held change on top of whatever is there now, or throws it away.
 * Applying it may still be refused: then it stays held, with that reason.
 */
export async function decideHeld(
  stores: Stores,
  id: string,
  { decision, reason }: { decision: "apply" | "discard"; reason: string },
  by: UserPrincipal,
): Promise<Outcome> {
  const { pool } = stores;
  const claimed = await withTransaction(pool, async (client) => {
    const revision = await findRevision(client, id, true);
    if (revision === undefined) throw new HttpProblem(404, "revision_not_found");
    if (revision.state !== "held" || revision.holdReason === null) {
      throw new HttpProblem(409, "not_held", "Somebody decided about it already.");
    }
    const { rows } = await client.query<{ programmeId: string; country: string }>(
      `SELECT f.programme_id AS "programmeId", p.country FROM field_records f
         JOIN programmes p ON p.id = f.programme_id WHERE f.id = $1 FOR UPDATE OF f`,
      [revision.recordId],
    );
    const [record] = rows;
    if (
      record === undefined ||
      !inScope(by, { country: record.country, programmeId: record.programmeId })
    ) {
      throw new HttpProblem(404, "revision_not_found");
    }
    const deciders: readonly string[] = HELD_DECIDERS[revision.holdReason];
    if (!by.roles.some((role) => deciders.includes(role))) {
      throw new HttpProblem(403, "forbidden", `Only ${deciders.join(", ")} decide about this.`);
    }
    if (revision.officerId === by.id) {
      throw new HttpProblem(403, "separation_of_duties", "Whoever sent it cannot decide.");
    }
    await recordAudit(client, {
      producer: "registry-svc",
      actor: { type: "user", id: by.id },
      action: decision === "apply" ? "field_record.released" : "field_record.discarded",
      target: { type: "field_record", id: revision.recordId },
      before: { revision_id: id, state: "held", hold_reason: revision.holdReason },
      after: { revision_id: id, state: decision === "apply" ? "received" : "discarded" },
      reason,
    });
    if (decision === "discard") {
      await client.query(
        `UPDATE record_revisions SET state = 'discarded', decided_by = $2, decided_at = now(),
                decision_reason = $3 WHERE id = $1`,
        [id, by.id, reason],
      );
      return undefined;
    }
    const { rowCount } = await client.query(
      `UPDATE field_records SET applying = $2, applying_since = now()
        WHERE id = $1 AND applying IS NULL`,
      [revision.recordId, id],
    );
    if (rowCount !== 1) throw new HttpProblem(409, "try_again", "Another change is being applied.");
    await client.query(
      `UPDATE record_revisions SET state = 'received', decided_by = $2, decided_at = now(),
              decision_reason = $3 WHERE id = $1`,
      [id, by.id, reason],
    );
    return findRevision(client, id);
  });
  if (claimed === undefined) return { revisionId: id, outcome: "discarded" };
  const outcome = await proceed(stores, claimed);
  if (outcome.outcome === "held") {
    throw new HttpProblem(
      409,
      outcome.problem ?? "refused",
      "It could not be applied, and is held again.",
    );
  }
  return outcome;
}
