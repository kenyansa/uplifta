import { randomBytes } from "node:crypto";
import { recordAudit, type AuditEntry } from "@uplifta/audit-client";
import { inScope, mayCall, type Principal } from "@uplifta/auth";
import { withTransaction, type Pool } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { newDataKey, open, seal } from "./envelope.ts";
import {
  READERS,
  isLookupKind,
  lookupInput,
  isTextKind,
  normalise,
  type Country,
  type Kind,
} from "./fields.ts";
import type { Keys } from "./keys.ts";
import { nameScore } from "./names.ts";

export interface Vault {
  pool: Pool;
  keys: Keys;
}

const PRODUCER = "vault-svc";
const about = (token: string): Pick<AuditEntry, "producer" | "target"> => ({
  producer: PRODUCER,
  target: { type: "token", id: token },
});
/** A row's value opens only as this token, of this kind, in this country. */
export const bond = (token: string, country: string) => `${token}:${country}`;

function clean(kind: Kind, value: string, country: Country, where: string): string {
  const written = normalise(kind, value, country);
  // Which one, but never what it was.
  if (written === undefined) {
    throw new HttpProblem(400, "invalid_value", `${where} is not a ${kind} of ${country}`);
  }
  return written;
}

export interface TokenRequest {
  /** The caller's own id for this request: asked again, it gets the same tokens. */
  requestId: string;
  country: Country;
  values: readonly { kind: Kind; value: string }[];
}

/** Stores values and returns a token for each, in order. */
export async function tokenise(
  { pool, keys }: Vault,
  caller: string,
  { requestId, country, values }: TokenRequest,
): Promise<string[]> {
  const items = values.map(({ kind, value }, n) => {
    const token = `tok_${kind}_${randomBytes(16).toString("hex")}`;
    const written = clean(kind, value, country, `values[${String(n)}]`);
    const key = newDataKey();
    return { token, kind, written, key, sealed: seal(written, key, bond(token, country)) };
  });
  const fingerprintOf = JSON.stringify([
    country,
    items.map(({ kind, written }) => [kind, written]),
  ]);
  const [[fingerprint = "", ...hashes], wrapped] = await Promise.all([
    keys.hash([
      `request:${fingerprintOf}`,
      ...items.map(({ kind, written }) => lookupInput(kind, written, country)),
    ]),
    keys.wrap(items.map(({ key }) => key)),
  ]);

  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO requests (caller, request_id, fingerprint) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [caller, requestId, fingerprint],
    );
    if (rowCount === 0) {
      const { rows } = await client.query<{ token: string; same: boolean }>(
        `SELECT t.token, r.fingerprint = $3 AS same
           FROM requests r JOIN tokens t USING (caller, request_id)
          WHERE r.caller = $1 AND r.request_id = $2 ORDER BY t.position`,
        [caller, requestId, fingerprint],
      );
      if (rows[0]?.same !== true) throw new HttpProblem(422, "request_id_reused");
      return rows.map(({ token }) => token);
    }
    for (const [n, { token, kind, sealed }] of items.entries()) {
      await client.query(
        `INSERT INTO tokens
           (token, kind, country, caller, request_id, position, sealed, wrapped_key, lookup_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          token,
          kind,
          country,
          caller,
          requestId,
          n,
          sealed,
          wrapped[n],
          isLookupKind(kind) ? hashes[n] : null,
        ],
      );
      await recordAudit(client, {
        ...about(token),
        actor: { type: "service", id: caller },
        action: "vault.tokenised",
        before: null,
        after: { kind, country, request_id: requestId },
      });
    }
    return items.map(({ token }) => token);
  });
}

/** The tokens that stand for this value, oldest first. Decrypts nothing. */
export async function lookUp(
  { pool, keys }: Vault,
  { kind, value, country }: { kind: Kind; value: string; country: Country },
): Promise<string[]> {
  const written = clean(kind, value, country, "value");
  const [hash] = await keys.hash([lookupInput(kind, written, country)]);
  const { rows } = await pool.query<{ token: string }>(
    "SELECT token FROM tokens WHERE lookup_hash = $1 ORDER BY created_at, token",
    [hash],
  );
  return rows.map(({ token }) => token);
}

interface Row {
  kind: Kind;
  country: Country;
  sealed: Buffer;
  wrapped_key: string;
}

/**
 * Reads the value behind a token, for those who may (§5.5). It is on the audit
 * trail before the caller has it. So is an attempt by someone who may not.
 */
export async function detokenise(
  { pool, keys }: Vault,
  caller: Principal,
  token: string,
  reason: string,
): Promise<{ kind: Kind; value: string }> {
  const { rows } = await pool.query<Row>(
    "SELECT kind, country, sealed, wrapped_key FROM tokens WHERE token = $1",
    [token],
  );
  const [row] = rows;
  if (row === undefined) throw new HttpProblem(404, "not_found");
  const { kind, country } = row;

  const audit = (action: string) =>
    withTransaction(pool, (client) =>
      recordAudit(client, {
        ...about(token),
        actor: { type: caller.type, id: caller.id },
        action,
        before: null,
        after: null,
        reason,
      }),
    );
  const problem = !mayCall(caller, READERS[kind])
    ? "field_not_allowed"
    : inScope(caller, { country })
      ? undefined
      : "out_of_scope";
  if (problem !== undefined) {
    await audit("vault.detokenise_refused");
    throw new HttpProblem(403, problem);
  }

  const key = await keys.unwrap(row.wrapped_key);
  const value = open(row.sealed, key, bond(token, country));
  await audit("vault.detokenised");
  return { kind, value };
}

/**
 * How alike a value is to the one behind a token, from 0 to 100. Only the score
 * leaves: the registry has to know whether a card or a phone is this person's,
 * and not what their name is (§5.5). Anything but a name is the same or not.
 */
export async function compare(
  { pool, keys }: Vault,
  caller: string,
  token: string,
  value: string,
): Promise<number> {
  const { rows } = await pool.query<Row>(
    "SELECT kind, country, sealed, wrapped_key FROM tokens WHERE token = $1",
    [token],
  );
  const [row] = rows;
  if (row === undefined) throw new HttpProblem(404, "not_found");
  const { kind, country } = row;
  // A score would let someone guess somebody's words.
  if (isTextKind(kind)) throw new HttpProblem(400, "not_comparable", "Words are not compared.");
  const written = clean(kind, value, country, "value");
  const key = await keys.unwrap(row.wrapped_key);
  const ours = open(row.sealed, key, bond(token, country));
  const score = kind === "full_name" ? nameScore(ours, written) : ours === written ? 100 : 0;
  await withTransaction(pool, (client) =>
    recordAudit(client, {
      ...about(token),
      actor: { type: "service", id: caller },
      action: "vault.compared",
      before: null,
      after: { score },
    }),
  );
  return score;
}

/**
 * After Vault's key was rotated: wraps every data key with its newest version,
 * so that an old one opens nothing any more. The values are not touched.
 */
export async function rewrapKeys(
  { pool, keys }: Vault,
  batchSize = 500,
): Promise<{ version: number; count: number }> {
  const version = await keys.newestVersion();
  let count = 0;
  for (;;) {
    const { rows } = await pool.query<{ token: string; wrapped_key: string }>(
      "SELECT token, wrapped_key FROM tokens WHERE key_version < $1 ORDER BY token LIMIT $2",
      [version, batchSize],
    );
    if (rows.length === 0) return { version, count };
    const old = rows.map((row) => row.wrapped_key);
    const wrapped = await keys.rewrap(old);
    count += await withTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE tokens t SET wrapped_key = n.wrapped
           FROM unnest($1::text[], $2::text[], $3::text[]) AS n (token, old, wrapped)
          WHERE t.token = n.token AND t.wrapped_key = n.old`,
        [rows.map(({ token }) => token), old, wrapped],
      );
      const done = rowCount ?? 0;
      if (done > 0) {
        await recordAudit(client, {
          producer: PRODUCER,
          actor: { type: "system", id: PRODUCER },
          action: "vault.keys_rewrapped",
          target: { type: "key", id: "pii" },
          before: null,
          after: { version, count: done },
        });
      }
      return done;
    });
  }
}
