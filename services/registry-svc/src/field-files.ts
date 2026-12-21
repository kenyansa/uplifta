// Photos and consent evidence from phones (§9.3), sent in parts after their
// records or before them. The vault keeps them (ADR-0010); here is which file
// is whose. A photo is compared with all others of the country once it is
// both complete and somebody's, and risk-svc hears whom else it is of (§9.4).
import { PhotoCheckedV1, createEvent, type PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { eventTraceId, type Logger } from "@uplifta/logger";
import { enqueueAll, prepare } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import type { Device } from "./devices.ts";
import { programmeById } from "./programmes.ts";
import type { Vault, VaultFile } from "./vault.ts";

interface Stores {
  pool: Pool;
  vault: Vault;
  logger: Logger;
}

/** Now if it can be; if not, the service does it again every few seconds (server.ts). */
async function photosNow(stores: Stores): Promise<void> {
  await checkPhotos(stores).catch((error: unknown) => {
    stores.logger.warn({ err: error }, "could not compare photos yet; will try again");
  });
}

/** What a phone makes: JPEG photos, PNG signatures and recordings of its own kind. */
export const FILE_TYPES = {
  photo: ["image/jpeg"],
  consent_evidence: ["image/png", "image/jpeg", "audio/webm", "audio/ogg", "audio/mp4"],
} as const;
export type FieldFileKind = keyof typeof FILE_TYPES;

export interface FieldFile {
  id: string;
  kind: FieldFileKind;
  size: number;
  parts: number;
  missing: number[];
  complete: boolean;
}

interface Known {
  id: string;
  deviceId: string;
  officerId: string;
  programmeId: string;
  kind: FieldFileKind;
  sha256: string;
  size: number;
  token: string;
  completedAt: Date | null;
}
async function knownFile(pool: Pool, id: string): Promise<Known | undefined> {
  const { rows } = await pool.query<Known>(
    `SELECT id, device_id AS "deviceId", officer_id AS "officerId", programme_id AS "programmeId",
            kind, sha256, size, token, completed_at AS "completedAt"
       FROM field_files WHERE id = $1`,
    [id],
  );
  return rows[0];
}

const show = (known: Known, status: VaultFile): FieldFile => ({
  id: known.id,
  kind: known.kind,
  size: known.size,
  parts: status.parts,
  missing: status.missing,
  complete: status.complete,
});

/**
 * Announces a file, by the phone's own id for it. Asked again, it says which
 * parts are still missing. A revoked phone may still send: what its records
 * name is kept, and its records wait for a person.
 */
export async function startUpload(
  { pool, vault }: Stores,
  device: Device,
  file: {
    id: string;
    programmeId: string;
    kind: FieldFileKind;
    contentType: string;
    size: number;
    sha256: string;
  },
): Promise<FieldFile> {
  const known = await knownFile(pool, file.id);
  if (known !== undefined) {
    const same =
      known.deviceId === device.id &&
      known.kind === file.kind &&
      known.sha256 === file.sha256 &&
      known.size === file.size;
    if (!same) throw new HttpProblem(409, "file_conflict", "This id is another file's.");
    return show(known, await vault.fileStatus(known.token));
  }
  const { country } = await programmeById(pool, file.programmeId);
  const status = await vault.startFile({
    requestId: file.id,
    country,
    kind: file.kind,
    contentType: file.contentType,
    size: file.size,
    sha256: file.sha256,
  });
  await pool.query(
    `INSERT INTO field_files (id, device_id, officer_id, programme_id, kind, sha256, size, token)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
    [
      file.id,
      device.id,
      device.officerId,
      file.programmeId,
      file.kind,
      file.sha256,
      file.size,
      status.token,
    ],
  );
  const kept = await knownFile(pool, file.id);
  if (kept?.deviceId !== device.id) throw new HttpProblem(409, "file_conflict");
  return show(kept, status);
}

/** One part. The last one completes it, and it goes to whose it is. */
export async function putUploadPart(
  stores: Stores,
  device: Device,
  id: string,
  n: number,
  bytes: Buffer,
): Promise<FieldFile> {
  const { pool, vault } = stores;
  const known = await knownFile(pool, id);
  if (known?.deviceId !== device.id) throw new HttpProblem(404, "file_not_found");
  const status = await vault.putPart(known.token, n, bytes);
  if (status.complete && known.completedAt === null) {
    await pool.query(
      "UPDATE field_files SET completed_at = now() WHERE id = $1 AND completed_at IS NULL",
      [id],
    );
    await linkFiles(stores, { fileId: id });
  }
  return show(known, status);
}

/**
 * Gives complete files to the people of applied records that name them, by
 * the hash the signed record holds: a file that is not the one taken is
 * nobody's. Called when either comes.
 */
export async function linkFiles(
  stores: Stores,
  of: { fileId: string } | { revisionId: string },
): Promise<void> {
  const { pool } = stores;
  const [fileId, revisionId] = "fileId" in of ? [of.fileId, null] : [null, of.revisionId];
  const which = `FROM record_files rf
      JOIN record_revisions rr ON rr.id = rf.revision_id AND rr.state = 'applied'
      JOIN field_records r ON r.id = rr.record_id
      JOIN field_files f ON f.id = rf.file_id AND f.sha256 = rf.sha256
                        AND f.completed_at IS NOT NULL AND f.kind = rf.role
     WHERE (rf.file_id = $1 OR rf.revision_id = $2)`;
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO beneficiary_photos (file_id, beneficiary_id, token)
       SELECT f.id, r.beneficiary_id, f.token ${which} AND rf.role = 'photo'
       ON CONFLICT DO NOTHING`,
      [fileId, revisionId],
    );
    await client.query(
      `UPDATE consents c SET evidence_token = x.token
         FROM (SELECT r.beneficiary_id, f.token, f.sha256 ${which}
                  AND rf.role = 'consent_evidence') x
        WHERE c.beneficiary_id = x.beneficiary_id AND c.evidence_sha256 = x.sha256
          AND c.evidence_token IS NULL`,
      [fileId, revisionId],
    );
  });
  await photosNow(stores);
}

/** Compares each new photo with all others of the country, inside the vault. */
export async function checkPhotos({ pool, vault }: Stores): Promise<number> {
  const { rows } = await pool.query<{
    fileId: string;
    beneficiaryId: string;
    token: string;
  }>(
    `SELECT file_id AS "fileId", beneficiary_id AS "beneficiaryId", token
       FROM beneficiary_photos WHERE checked_at IS NULL ORDER BY created_at LIMIT 50`,
  );
  for (const photo of rows) {
    const same = await vault.samePhotos(photo.token);
    await withTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE beneficiary_photos SET checked_at = now()
          WHERE file_id = $1 AND beneficiary_id = $2 AND checked_at IS NULL`,
        [photo.fileId, photo.beneficiaryId],
      );
      if (rowCount === 0) return;
      // The same file named by two records is the same photo too.
      const { rows: others } = await client.query<{ id: string }>(
        `SELECT DISTINCT beneficiary_id AS id FROM beneficiary_photos
          WHERE token = ANY($1::text[]) AND beneficiary_id <> $2 ORDER BY 1 LIMIT 500`,
        [[...same, photo.token], photo.beneficiaryId],
      );
      const { rows: about } = await client.query<{
        programmeId: string;
        country: PayoutCountry;
        officer: string;
      }>(
        `SELECT b.programme_id AS "programmeId", b.country, f.officer_id AS officer
           FROM beneficiaries b, field_files f WHERE b.id = $1 AND f.id = $2`,
        [photo.beneficiaryId, photo.fileId],
      );
      const [of] = about;
      if (of === undefined) return;
      await enqueueAll(client, [
        prepare(
          PhotoCheckedV1,
          createEvent(PhotoCheckedV1, {
            producer: "registry-svc",
            trace_id: eventTraceId(),
            aggregate_id: photo.beneficiaryId,
            aggregate_version: 1,
            payload: {
              beneficiary_id: photo.beneficiaryId,
              programme_id: of.programmeId,
              country: of.country,
              officer_id: of.officer,
              checked_at: new Date().toISOString(),
              same_photo: others.map(({ id }) => id),
            },
          }),
        ),
      ]);
    });
  }
  return rows.length;
}
