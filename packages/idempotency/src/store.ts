import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { MigrationSet, Pool } from "@uplifta/db";
import { hashKey, hashRequest, open, seal } from "./seal.ts";

/** The key table. Run it with the service's own migrations. */
export const idempotencyMigrations: MigrationSet = {
  name: "idempotency",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};

export interface KeyedRequest {
  /** Who sent it: `user:<id>`. */
  principal: string;
  key: string;
  /** Everything that makes it this request and no other: method, path, body. */
  parts: readonly (string | Uint8Array)[];
}

export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** The right to carry a request out. */
export interface Claim {
  principal: string;
  key: string;
  attempt: string;
}

export type Begun =
  /** Carry it out, then `complete` or `release` it. */
  | { outcome: "execute"; claim: Claim }
  /** It was carried out before: this was the response. */
  | { outcome: "replay"; response: StoredResponse }
  /** It is being carried out right now. */
  | { outcome: "in_progress" }
  /** The key was used for a different request. */
  | { outcome: "mismatch" };

export interface IdempotencyStore {
  begin(request: KeyedRequest): Promise<Begun>;
  /** Saves the response for repeats. False if another execution has taken over. */
  complete(claim: Claim, response: StoredResponse): Promise<boolean>;
  /**
   * Lets the same request be tried again, when its outcome is not known or
   * not final. The key stays bound to the request.
   */
  release(claim: Claim): Promise<void>;
}

const encode = (response: StoredResponse) =>
  JSON.stringify({ ...response, body: Buffer.from(response.body).toString("base64") });
function decode(text: string): StoredResponse {
  const stored = JSON.parse(text) as Omit<StoredResponse, "body"> & { body: string };
  return { ...stored, body: Buffer.from(stored.body, "base64") };
}

export interface StoreOptions {
  pool: Pool;
  /**
   * How long an execution may take before it is taken for dead and the request
   * may be tried again. Must be longer than any request can run.
   */
  lockMs: number;
}

export function createIdempotencyStore({ pool, lockMs }: StoreOptions): IdempotencyStore {
  return {
    async begin({ principal, key, parts }) {
      const keyHash = hashKey(key);
      const requestHash = hashRequest(key, parts);
      const attempt = randomUUID();
      // One statement, so of many at once exactly one gets the row: the first,
      // or the first after the one before it was released or died.
      const claimed = await pool.query(
        `INSERT INTO idempotency_keys AS k
           (principal, key_hash, request_hash, attempt, locked_until)
         VALUES ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')
         ON CONFLICT (principal, key_hash) DO UPDATE
           SET attempt = excluded.attempt, locked_until = excluded.locked_until
           WHERE k.response IS NULL AND k.locked_until <= now()
             AND k.request_hash = excluded.request_hash
         RETURNING attempt`,
        [principal, keyHash, requestHash, attempt, lockMs],
      );
      if (claimed.rowCount === 1) {
        return { outcome: "execute", claim: { principal, key, attempt } };
      }
      const { rows } = await pool.query<{ request_hash: Buffer; response: Buffer | null }>(
        "SELECT request_hash, response FROM idempotency_keys WHERE principal = $1 AND key_hash = $2",
        [principal, keyHash],
      );
      const [row] = rows;
      // Pruned in between. The sender tries again and finds the key free.
      if (row === undefined) return { outcome: "in_progress" };
      if (!row.request_hash.equals(requestHash)) return { outcome: "mismatch" };
      return row.response === null
        ? { outcome: "in_progress" }
        : { outcome: "replay", response: decode(open(key, row.response)) };
    },

    async complete({ principal, key, attempt }, response) {
      const { rowCount } = await pool.query(
        `UPDATE idempotency_keys SET response = $4
         WHERE principal = $1 AND key_hash = $2 AND attempt = $3 AND response IS NULL`,
        [principal, hashKey(key), attempt, seal(key, encode(response))],
      );
      return rowCount === 1;
    },

    async release({ principal, key, attempt }) {
      await pool.query(
        `UPDATE idempotency_keys SET locked_until = now()
         WHERE principal = $1 AND key_hash = $2 AND attempt = $3 AND response IS NULL`,
        [principal, hashKey(key), attempt],
      );
    },
  };
}

/** Forgets old keys. A request repeated after that is carried out anew. */
export async function pruneIdempotencyKeys(
  pool: Pool,
  { retentionHours }: { retentionHours: number },
): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM idempotency_keys
     WHERE created_at < now() - $1 * interval '1 hour' AND locked_until <= now()`,
    [retentionHours],
  );
  return rowCount ?? 0;
}
