// Files: photos, consent evidence, and records that wait for a person
// (ADR-0010). They come in parts over networks that drop, each part sealed on
// its own with the file's data key. Only a file whose parts add up to the
// SHA-256 it was announced with is complete, and only then can it be used.
import { createHash, randomBytes } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import { inScope, mayCall, type Access, type Principal } from "@uplifta/auth";
import { withTransaction, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { newDataKey, openBytes, sealBytes } from "./envelope.ts";
import type { Country } from "./fields.ts";
import { SAME_PHOTO_BITS, photoHash } from "./photos.ts";
import type { Vault } from "./tokens.ts";

/** What a part is, except the last. Small enough for a slow network to finish one. */
export const PART_BYTES = 256 * 1024;

export const FILE_KINDS = ["photo", "consent_evidence", "record"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

interface KindRules {
  types: readonly string[];
  maxBytes: number;
  /** Who may read one back, always with a reason, and staff only where they work. */
  readers: Access;
}
/** Those who judge whether somebody is who they say, and whether they agreed (D33). */
const JUDGES: Access = { users: ["verifier", "risk_analyst"] };
export const FILE_RULES: Readonly<Record<FileKind, KindRules>> = {
  // Phones make them JPEGs of at most 1,280 pixels: 100 to 300 KB.
  photo: { types: ["image/jpeg"], maxBytes: 2 * 1024 * 1024, readers: JUDGES },
  consent_evidence: {
    types: ["image/png", "image/jpeg", "audio/webm", "audio/ogg", "audio/mp4"],
    maxBytes: 5 * 1024 * 1024,
    readers: JUDGES,
  },
  // To apply one that a person released, and to give officers their own on another phone.
  record: {
    types: ["application/json"],
    maxBytes: 64 * 1024,
    readers: { services: ["registry-svc"] },
  },
};

const PRODUCER = "vault-svc";
const partsOf = (size: number) => Math.ceil(size / PART_BYTES);
/** A part opens only as this part of this file, in this country. */
const bondOf = (token: string, country: string, n: number) => `${token}:${country}:${String(n)}`;
const sizeOf = (size: number, n: number) => Math.min(PART_BYTES, size - n * PART_BYTES);

interface FileRow {
  token: string;
  kind: FileKind;
  content_type: string;
  country: Country;
  caller: string;
  size: number;
  sha256: string;
  parts: number;
  wrapped_key: string;
  completed_at: Date | null;
}
const COLUMNS =
  "token, kind, content_type, country, caller, size, sha256, parts, wrapped_key, completed_at";

export interface FileStatus {
  token: string;
  kind: FileKind;
  size: number;
  parts: number;
  /** Which parts have not come yet, by number from 0. */
  missing: number[];
  complete: boolean;
}

async function statusOf(db: Queryable, row: FileRow): Promise<FileStatus> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT n FROM file_parts WHERE token = $1 ORDER BY n",
    [row.token],
  );
  const have = new Set(rows.map(({ n }) => n));
  const complete = row.completed_at !== null;
  return {
    token: row.token,
    kind: row.kind,
    size: row.size,
    parts: row.parts,
    missing: complete
      ? []
      : Array.from({ length: row.parts }, (_, n) => n).filter((n) => !have.has(n)),
    complete,
  };
}

async function fileOf(db: Queryable, caller: string, token: string, lock = false) {
  const { rows } = await db.query<FileRow>(
    `SELECT ${COLUMNS} FROM files WHERE token = $1 ${lock ? "FOR UPDATE" : ""}`,
    [token],
  );
  const [row] = rows;
  // Another caller's file is none of theirs: the same answer as none at all.
  if (row?.caller !== caller) throw new HttpProblem(404, "not_found");
  return row;
}

export interface NewFile {
  requestId: string;
  country: Country;
  kind: FileKind;
  contentType: string;
  size: number;
  sha256: string;
}

/** Announces a file. Asked again with the same request id, it says what is still missing. */
export async function startFile(
  { pool, keys }: Vault,
  caller: string,
  file: NewFile,
): Promise<FileStatus & { created: boolean }> {
  const rules = FILE_RULES[file.kind];
  if (!rules.types.includes(file.contentType)) {
    throw new HttpProblem(
      422,
      "wrong_content_type",
      `A ${file.kind} cannot be ${file.contentType}`,
    );
  }
  if (file.size > rules.maxBytes) throw new HttpProblem(422, "file_too_big");
  const known = await pool.query<FileRow>(
    `SELECT ${COLUMNS} FROM files WHERE caller = $1 AND request_id = $2`,
    [caller, file.requestId],
  );
  const same = (row: FileRow) =>
    row.kind === file.kind &&
    row.content_type === file.contentType &&
    row.country === file.country &&
    row.size === file.size &&
    row.sha256 === file.sha256;
  if (known.rows[0] !== undefined) {
    if (!same(known.rows[0])) throw new HttpProblem(422, "request_id_reused");
    return { ...(await statusOf(pool, known.rows[0])), created: false };
  }
  const token = `tok_file_${randomBytes(16).toString("hex")}`;
  const [wrapped = ""] = await keys.wrap([newDataKey()]);
  const { rows } = await pool.query<FileRow>(
    `INSERT INTO files (token, kind, content_type, country, caller, request_id, size, sha256, parts,
                        wrapped_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (caller, request_id) DO NOTHING RETURNING ${COLUMNS}`,
    [
      token,
      file.kind,
      file.contentType,
      file.country,
      caller,
      file.requestId,
      file.size,
      file.sha256,
      partsOf(file.size),
      wrapped,
    ],
  );
  // Somebody else was first with the same request: theirs is the one.
  if (rows[0] === undefined)
    return { ...(await startFile({ pool, keys }, caller, file)), created: false };
  return { ...(await statusOf(pool, rows[0])), created: true };
}

/** Keeps one part. The same part twice keeps the first. The last one completes the file. */
export async function putPart(
  { pool, keys }: Vault,
  caller: string,
  token: string,
  n: number,
  bytes: Buffer,
): Promise<FileStatus> {
  const file = await fileOf(pool, caller, token);
  if (n >= file.parts) throw new HttpProblem(422, "no_such_part");
  if (bytes.length !== sizeOf(file.size, n)) throw new HttpProblem(422, "wrong_part_size");
  if (file.completed_at === null) {
    const key = await keys.unwrap(file.wrapped_key);
    await pool.query(
      "INSERT INTO file_parts (token, n, sealed) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [token, n, sealBytes(bytes, key, bondOf(token, file.country, n))],
    );
    const { rows } = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM file_parts WHERE token = $1",
      [token],
    );
    if ((rows[0]?.count ?? 0) === file.parts) await complete({ pool, keys }, caller, token, key);
  }
  return statusOf(pool, await fileOf(pool, caller, token));
}

async function partsTogether(db: Queryable, file: FileRow, key: Buffer): Promise<Buffer> {
  const { rows } = await db.query<{ n: number; sealed: Buffer }>(
    "SELECT n, sealed FROM file_parts WHERE token = $1 ORDER BY n",
    [file.token],
  );
  return Buffer.concat(
    rows.map(({ n, sealed }) => openBytes(sealed, key, bondOf(file.token, file.country, n))),
  );
}

async function complete({ pool }: Vault, caller: string, token: string, key: Buffer) {
  await withTransaction(pool, async (client) => {
    const file = await fileOf(client, caller, token, true);
    if (file.completed_at !== null) return;
    const bytes = await partsTogether(client, file, key);
    const refuse = async (code: string) => {
      // All parts again: which one was wrong cannot be told.
      await client.query("DELETE FROM file_parts WHERE token = $1", [token]);
      return code;
    };
    let problem: string | undefined;
    let hash: bigint | undefined;
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      problem = await refuse("file_does_not_match");
    } else if (file.kind === "photo") {
      hash = photoHash(bytes);
      if (hash === undefined) problem = await refuse("not_a_photo");
    }
    if (problem !== undefined) {
      await recordAudit(client, {
        producer: PRODUCER,
        actor: { type: "service", id: caller },
        action: "vault.file_refused",
        target: { type: "token", id: token },
        before: null,
        after: { problem },
      });
      return problem;
    }
    await client.query("UPDATE files SET completed_at = now(), photo_hash = $2 WHERE token = $1", [
      token,
      hash ?? null,
    ]);
    await recordAudit(client, {
      producer: PRODUCER,
      actor: { type: "service", id: caller },
      action: "vault.file_stored",
      target: { type: "token", id: token },
      before: null,
      after: { kind: file.kind, country: file.country, size: file.size },
    });
    return undefined;
  }).then((problem) => {
    // After the transaction: the refusal and its audit are kept.
    if (problem !== undefined) throw new HttpProblem(422, problem);
  });
}

export const fileStatus = async ({ pool }: Vault, caller: string, token: string) =>
  statusOf(pool, await fileOf(pool, caller, token));

/** The file, for those who may read its kind. On the audit trail before they have it. */
export async function readFile(
  { pool, keys }: Vault,
  caller: Principal,
  token: string,
  reason: string,
): Promise<{ kind: FileKind; contentType: string; bytes: Buffer }> {
  const { rows } = await pool.query<FileRow>(`SELECT ${COLUMNS} FROM files WHERE token = $1`, [
    token,
  ]);
  const [file] = rows;
  if (file === undefined || file.completed_at === null) throw new HttpProblem(404, "not_found");
  const audit = (action: string) =>
    withTransaction(pool, (client) =>
      recordAudit(client, {
        producer: PRODUCER,
        actor: { type: caller.type, id: caller.id },
        action,
        target: { type: "token", id: token },
        before: null,
        after: null,
        reason,
      }),
    );
  if (
    !mayCall(caller, FILE_RULES[file.kind].readers) ||
    !inScope(caller, { country: file.country })
  ) {
    await audit("vault.file_read_refused");
    throw new HttpProblem(403, "file_not_allowed");
  }
  const bytes = await partsTogether(pool, file, await keys.unwrap(file.wrapped_key));
  await audit("vault.file_read");
  return { kind: file.kind, contentType: file.content_type, bytes };
}

/** Other photos of the country that are this one, made smaller or saved again. Tokens only. */
export async function samePhotos(
  { pool }: Vault,
  caller: string,
  token: string,
): Promise<string[]> {
  const file = await fileOf(pool, caller, token);
  if (file.kind !== "photo") throw new HttpProblem(422, "not_a_photo");
  if (file.completed_at === null) throw new HttpProblem(409, "file_not_complete");
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ token: string }>(
      `SELECT o.token FROM files f JOIN files o
           ON o.country = f.country AND o.photo_hash IS NOT NULL AND o.token <> f.token
        WHERE f.token = $1 AND bit_count(int8send(o.photo_hash # f.photo_hash)) <= $2
        ORDER BY o.created_at, o.token LIMIT 500`,
      [token, SAME_PHOTO_BITS],
    );
    await recordAudit(client, {
      producer: PRODUCER,
      actor: { type: "service", id: caller },
      action: "vault.photos_compared",
      target: { type: "token", id: token },
      before: null,
      after: { found: rows.length },
    });
    return rows.map((row) => row.token);
  });
}

/** As `rewrapKeys` does for values: after a rotation, no old key version opens a file. */
export async function rewrapFileKeys({ pool, keys }: Vault, batchSize = 500): Promise<number> {
  const version = await keys.newestVersion();
  let count = 0;
  for (;;) {
    const { rows } = await pool.query<{ token: string; wrapped_key: string }>(
      "SELECT token, wrapped_key FROM files WHERE key_version < $1 ORDER BY token LIMIT $2",
      [version, batchSize],
    );
    if (rows.length === 0) return count;
    const old = rows.map((row) => row.wrapped_key);
    const wrapped = await keys.rewrap(old);
    const { rowCount } = await pool.query(
      `UPDATE files f SET wrapped_key = n.wrapped
         FROM unnest($1::text[], $2::text[], $3::text[]) AS n (token, old, wrapped)
        WHERE f.token = n.token AND f.wrapped_key = n.old`,
      [rows.map(({ token }) => token), old, wrapped],
    );
    count += rowCount ?? 0;
  }
}
