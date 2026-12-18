// Finding people who may be the same, without anybody outside seeing who they
// are, or a copy of the database telling it (ADR-0009).
import { createHmac } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { ALIKE, keysOf, likeness, searchKeysOf, type Identity } from "./alike.ts";
import { open, seal } from "./envelope.ts";
import type { Country } from "./fields.ts";
import { bond, type Vault } from "./tokens.ts";

/** Who somebody is here: the request that their name and birth date came in. */
interface Person extends Identity {
  requestId: string;
  nameToken: string;
  country: Country;
}

interface Row {
  request_id: string;
  country: Country;
  name_token: string;
  name_sealed: Buffer;
  name_key: string;
  birth_token: string;
  birth_sealed: Buffer;
  birth_key: string;
}
const PEOPLE = `
  SELECT n.request_id, n.country, n.token AS name_token, n.sealed AS name_sealed,
         n.wrapped_key AS name_key, b.token AS birth_token, b.sealed AS birth_sealed,
         b.wrapped_key AS birth_key
    FROM tokens n JOIN tokens b USING (caller, request_id)
   WHERE n.caller = $1 AND n.kind = 'full_name' AND b.kind = 'date_of_birth'`;

/** Opens people for as long as it takes to compare them. */
async function openAll({ keys }: Vault, rows: readonly Row[]): Promise<Person[]> {
  const opened = await keys.unwrapAll(rows.flatMap((row) => [row.name_key, row.birth_key]));
  return rows.map((row, n) => {
    const [nameKey, birthKey] = [opened[2 * n], opened[2 * n + 1]];
    if (nameKey === undefined || birthKey === undefined) throw new Error("Vault lost a key");
    return {
      requestId: row.request_id,
      nameToken: row.name_token,
      country: row.country,
      fullName: open(row.name_sealed, nameKey, bond(row.name_token, row.country)),
      dateOfBirth: open(row.birth_sealed, birthKey, bond(row.birth_token, row.country)),
    };
  });
}

/**
 * A secret for each key, which only Vault can make. Everything stored is derived
 * from it, and it is never stored. One order for all, so that two people who
 * are indexed at once do not wait for each other.
 */
const secretsFor = async ({ keys }: Vault, country: Country, of: readonly string[]) =>
  (await keys.hash([...new Set(of)].map((key) => `person:${country}:${key}`))).sort();
const derived = (secret: string, what: string): Buffer =>
  createHmac("sha256", secret).update(what).digest();
const hashAt = (secret: string, n: number) => derived(secret, `row:${String(n)}`);
const boundTo = (hash: Buffer) => `person:${hash.toString("hex")}`;

const PAGE = 64;
/** So many who share a name and a birth date or year are no lead any more. */
const MOST_ROWS = 1024;

/** The rows under each secret, and the first free number after them. */
async function rowsUnder(db: Queryable, secrets: readonly string[]) {
  const found = secrets.map((secret) => ({
    secret,
    free: 0,
    sealed: [] as Buffer[],
    hashes: [] as Buffer[],
  }));
  let open_ = found;
  for (let from = 0; open_.length > 0 && from < MOST_ROWS; from += PAGE) {
    const asked = new Map<string, { under: (typeof found)[number]; n: number }>();
    for (const under of open_) {
      for (let n = from; n < from + PAGE; n++) {
        asked.set(hashAt(under.secret, n).toString("hex"), { under, n });
      }
    }
    const { rows } = await db.query<{ hash: Buffer; sealed: Buffer }>(
      "SELECT hash, sealed FROM person_index WHERE hash = ANY($1::bytea[])",
      [[...asked.keys()].map((hex) => Buffer.from(hex, "hex"))],
    );
    const more = new Set<(typeof found)[number]>();
    for (const { hash, sealed } of rows) {
      const place = asked.get(hash.toString("hex"));
      if (place === undefined) continue;
      place.under.free = Math.max(place.under.free, place.n + 1);
      place.under.sealed.push(sealed);
      place.under.hashes.push(hash);
      more.add(place.under);
    }
    open_ = [...more];
  }
  return { found, complete: open_.length === 0 };
}

/** Puts somebody in the index, once. */
async function index(vault: Vault, caller: string, person: Person): Promise<void> {
  const secrets = await secretsFor(vault, person.country, keysOf(person));
  await withTransaction(vault.pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE requests SET indexed = true
        WHERE caller = $1 AND request_id = $2 AND NOT indexed`,
      [caller, person.requestId],
    );
    if (rowCount === 0) return;
    const { found } = await rowsUnder(client, secrets);
    for (const { secret, free } of found) {
      // Somebody else may take a number first: then the next.
      for (let n = free; n < MOST_ROWS; n++) {
        const hash = hashAt(secret, n);
        const sealed = seal(person.requestId, derived(secret, "seal"), boundTo(hash));
        const added = await client.query(
          "INSERT INTO person_index (hash, sealed) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [hash, sealed],
        );
        if (added.rowCount === 1) break;
      }
    }
  });
}

/** Indexes those who were stored before there was an index, in no order that says anything. */
export async function indexPeople(vault: Vault, caller = "registry-svc"): Promise<number> {
  for (let count = 0; ;) {
    const { rows } = await vault.pool.query<Row>(
      `${PEOPLE} AND EXISTS (SELECT FROM requests r WHERE r.caller = n.caller
          AND r.request_id = n.request_id AND NOT r.indexed) ORDER BY random() LIMIT 200`,
      [caller],
    );
    if (rows.length === 0) return count;
    for (const person of await openAll(vault, rows)) await index(vault, caller, person);
    count += rows.length;
  }
}

/**
 * Who may be the same as somebody: those named in `near`, who live around them,
 * and whoever in the country has a similar name and birth date. Only tokens of
 * people already stored are taken, never a name, so that nobody can try names
 * out. Only those who are alike come back, by token and score.
 */
export async function findSimilar(
  vault: Vault,
  caller: string,
  nameToken: string,
  near: readonly string[],
): Promise<{ similar: { token: string; score: number }[]; complete: boolean }> {
  const { pool } = vault;
  const { rows } = await pool.query<Row>(`${PEOPLE} AND n.token = $2`, [caller, nameToken]);
  const [person] = await openAll(vault, rows);
  if (person === undefined) throw new HttpProblem(404, "person_not_found");
  // First put in, then looked for: of two at one moment, at least one sees the other.
  await index(vault, caller, person);
  const secrets = await secretsFor(vault, person.country, searchKeysOf(person));
  const { found, complete } = await rowsUnder(pool, secrets);
  const elsewhere = new Set(
    found.flatMap(({ secret, sealed, hashes }) =>
      sealed.map((each, n) =>
        open(each, derived(secret, "seal"), boundTo(hashes[n] ?? Buffer.alloc(0))),
      ),
    ),
  );
  elsewhere.delete(person.requestId);
  const others = await pool.query<Row>(
    `${PEOPLE} AND n.country = $2 AND n.token <> $3
        AND (n.token = ANY($4::text[]) OR n.request_id = ANY($5::uuid[]))`,
    [caller, person.country, nameToken, near, [...elsewhere]],
  );
  const similar = (await openAll(vault, others.rows))
    .map((other) => ({ token: other.nameToken, score: likeness(person, other) }))
    .filter(({ score }) => score >= ALIKE)
    .sort((a, b) => b.score - a.score || (a.token < b.token ? -1 : 1));
  await audit(pool, caller, nameToken, "vault.similar_searched", {
    compared: others.rows.length,
    similar: similar.length,
  });
  return { similar, complete };
}

/** The other tokens of the same phone, account or ID number. Decrypts nothing. */
export async function findEqual(pool: Pool, caller: string, token: string): Promise<string[]> {
  const { rows } = await pool.query<{ token: string; itself: boolean }>(
    `SELECT o.token, o.token = t.token AS itself FROM tokens t JOIN tokens o USING (lookup_hash)
      WHERE t.token = $1 ORDER BY o.created_at, o.token`,
    [token],
  );
  if (rows.length === 0) throw new HttpProblem(404, "not_found");
  const others = rows.filter(({ itself }) => !itself).map((row) => row.token);
  await audit(pool, caller, token, "vault.equal_searched", { equal: others.length });
  return others;
}

/** Which of these places are exactly the same point. Where that is, stays here. */
export async function findSamePlace(
  vault: Vault,
  caller: string,
  token: string,
  among: readonly string[],
): Promise<string[]> {
  const { rows } = await vault.pool.query<{
    token: string;
    country: Country;
    sealed: Buffer;
    key: string;
  }>(
    `SELECT token, country, sealed, wrapped_key AS key FROM tokens
      WHERE kind = 'gps' AND token = ANY($1::text[]) ORDER BY token`,
    [[token, ...among]],
  );
  const keys = await vault.keys.unwrapAll(rows.map(({ key }) => key));
  const places = new Map(
    rows.map((row, n) => {
      const key = keys[n];
      if (key === undefined) throw new Error("Vault lost a key");
      return [row.token, open(row.sealed, key, bond(row.token, row.country))];
    }),
  );
  const wanted = places.get(token);
  if (wanted === undefined) throw new HttpProblem(404, "not_found");
  const same = among.filter((other) => other !== token && places.get(other) === wanted);
  await audit(vault.pool, caller, token, "vault.places_compared", {
    compared: places.size - 1,
    same: same.length,
  });
  return same;
}

const audit = (pool: Pool, caller: string, token: string, action: string, after: object) =>
  withTransaction(pool, (client) =>
    recordAudit(client, {
      producer: "vault-svc",
      actor: { type: "service", id: caller },
      action,
      target: { type: "token", id: token },
      before: null,
      after,
    }),
  );
