// Finding duplicates with a real Vault and Postgres (ADR-0009).
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase, startVault } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { openVault, provisionVault } from "../../../scripts/lib/vault.ts";
import { keysOf } from "../src/alike.ts";
import { buildApp } from "../src/app.ts";
import { vaultKeys, type Keys } from "../src/keys.ts";
import { migrationSets } from "../src/server.ts";
import { indexPeople } from "../src/similar.ts";

// A Vault of its own: app.test.ts retires a key's old version in the shared one.
let vault: Awaited<ReturnType<typeof startVault>>;
let keys: Keys;
const lines: string[] = [];
let auth: TestAuth;
let pool: Pool;
let app: App;
const appWith = (questionsPerMinute?: number) =>
  buildApp({
    version: "test",
    logger: createLogger({
      service: "vault-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    keys,
    authenticate: auth.authenticatorOf("vault-svc"),
    ...(questionsPerMinute === undefined ? {} : { questionsPerMinute }),
  });
beforeAll(async () => {
  vault = await startVault();
  const { rootToken } = await openVault(vault.url, undefined);
  keys = vaultKeys({ address: vault.url, token: await provisionVault(vault.url, rootToken) });
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "vault_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "vault-similar-test", max: 10 });
  app = appWith();
});
afterAll(async () => {
  await app.close();
  await pool.end();
  await vault.stop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE person_index, tokens, requests, outbox");
  lines.length = 0;
});

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- what the test expects
async function post<T>(url: string, payload: object, to = app) {
  const token = await auth.serviceToken("registry-svc", "vault-svc");
  const headers = { authorization: `Bearer ${token}` };
  const response = await to.inject({ method: "POST", url, headers, payload });
  return { status: response.statusCode, text: response.body, body: response.json<T>() };
}
const NAME = "Achieng Quillfeather Odhiambo";
const BORN = "1987-06-05";
/** Stores somebody, and gives their name's token. */
async function store(full_name = NAME, born = BORN, country = "KE"): Promise<string> {
  const { body } = await post<{ tokens: { token: string }[] }>("/tokens", {
    request_id: uuidV7(),
    country,
    values: [
      { kind: "full_name", value: full_name },
      { kind: "date_of_birth", value: born },
    ],
  });
  return body.tokens[0]?.token ?? "";
}
interface Found {
  similar: { name_token: string; score: number }[];
  complete: boolean;
}
async function search(name_token: string, near: string[] = []) {
  const { status, text, body } = await post<Found>("/people/similar", { name_token, near });
  if (status !== 200) throw new Error([text, ...lines.slice(-3)].join("\n"));
  return body.similar;
}
const rows = async () =>
  (
    await pool.query<{ hash: string; sealed: string }>(
      "SELECT encode(hash, 'hex') AS hash, encode(sealed, 'hex') AS sealed FROM person_index",
    )
  ).rows;

describe("anywhere in the country", () => {
  it("finds another spelling, order or birth date, and nobody else", async () => {
    const others = [
      await store("Odiambo Achien", BORN),
      await store(NAME, "1987-05-06"),
      await store(NAME, "1988-02-01"),
    ];
    await store("Grace Phiri", BORN);
    await store("Atieno Quillfeather", "1960-01-01");
    for (const token of others) await search(token);
    const found = await search(await store());
    expect(found.map(({ name_token }) => name_token).sort()).toEqual([...others].sort());
    expect(found.map(({ score }) => score)).toEqual(
      [...found.map((f) => f.score)].sort((a, b) => b - a),
    );
    expect(found[0]?.score).toBe(97);
  });

  it("finds whoever was stored before there was an index, and nobody abroad", async () => {
    const before = await store();
    const abroad = await store(NAME, BORN, "MW");
    const mine = await store();
    expect(await search(mine)).toEqual([]);
    expect(await indexPeople({ pool, keys })).toBe(2);
    expect(await indexPeople({ pool, keys })).toBe(0);
    expect(await search(mine, [abroad])).toEqual([{ name_token: before, score: 100 }]);
  });

  it("finds one of two who are stored at the same moment", async () => {
    const both = await Promise.all([store(), store()]);
    const found = await Promise.all(both.map((token) => search(token)));
    expect(found.flat().length).toBeGreaterThanOrEqual(1);
    const people = await Promise.all(Array.from({ length: 6 }, () => store()));
    await Promise.all(people.map((token) => search(token)));
    expect(await search(both[0])).toHaveLength(7);
  });
});

describe("around somebody", () => {
  it("compares those named, whom no lookup would find", async () => {
    const neighbour = await store("Xchieng Quillfeather Odhiambo", "1957-06-05");
    const stranger = await store("Grace Phiri", BORN);
    const mine = await store("Achieng Kwillfeather", BORN);
    expect(await search(mine)).toEqual([]);
    const other = await store("Achieng Quillfeather", "1957-06-05");
    const found = await search(mine, [neighbour, stranger, other]);
    expect(found.map(({ name_token }) => name_token)).toContain(other);
    // Those who are not alike are not mentioned, not even with a low score.
    expect(found.map(({ name_token }) => name_token)).not.toContain(stranger);
    expect(Math.min(...found.map(({ score }) => score))).toBeGreaterThanOrEqual(75);
  });
});

describe("what it gives away", () => {
  it("keeps nothing that repeats, can be read, or says whose it is", async () => {
    const people = [await store(), await store(), await store()];
    for (const token of people) await search(token);
    const kept = await rows();
    expect(kept).toHaveLength(3 * keysOf({ fullName: NAME, dateOfBirth: BORN }).length);
    expect(new Set(kept.map(({ hash }) => hash)).size).toBe(kept.length);
    expect(new Set(kept.map(({ sealed }) => sealed)).size).toBe(kept.length);
    // Nor does any part of a hash say which rows belong together.
    for (const part of [0, 16, 32, 48]) {
      const parts = new Set(kept.map(({ hash }) => hash.slice(part, part + 16)));
      expect(parts.size).toBe(kept.length);
    }
    const { rows: requests } = await pool.query<{ request_id: string }>(
      "SELECT request_id FROM requests",
    );
    const all = kept.map(({ sealed }) => sealed + Buffer.from(sealed, "hex").toString("latin1"));
    for (const { request_id } of requests) expect(all.join()).not.toContain(request_id);
    // The hash of a key made without Vault leads nowhere.
    const { rows: columns } = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'person_index'",
    );
    expect(columns.map(({ column_name }) => column_name).sort()).toEqual(["hash", "sealed"]);
  });

  it("answers with tokens and scores only, and logs and audits no name", async () => {
    await search(await store());
    const answer = await post<Found>("/people/similar", { name_token: await store() });
    expect(Object.keys(answer.body.similar[0] ?? {}).sort()).toEqual(["name_token", "score"]);
    const { rows: events } = await pool.query<{ row: string }>(
      "SELECT payload::text AS row FROM outbox",
    );
    const said = [answer.text, ...lines, ...events.map(({ row }) => row)].join("\n");
    expect(said).toContain("vault.similar_searched");
    expect(said).not.toMatch(/Quillfeather|Odhiambo|1987-06/i);
  });

  it("takes no name to try out, and nobody put together from two people", async () => {
    expect((await post("/people/similar", { name_token: NAME })).status).toBe(400);
    const only = await post<{ tokens: { token: string }[] }>("/tokens", {
      request_id: uuidV7(),
      country: "KE",
      values: [{ kind: "full_name", value: NAME }],
    });
    const name_token = only.body.tokens[0]?.token ?? "";
    expect((await post("/people/similar", { name_token })).status).toBe(404);
  });

  it("stops whoever asks too much", async () => {
    const slow = appWith(2);
    const name_token = await store();
    const asked = [];
    for (let n = 0; n < 3; n++) {
      asked.push((await post("/people/similar", { name_token }, slow)).status);
    }
    expect(asked).toEqual([200, 200, 429]);
    const compared = await post(`/tokens/${name_token}/compare`, { value: NAME }, slow);
    expect(compared.status).toBe(429);
    await slow.close();
  });

  it("is for the registry alone", async () => {
    for (const url of [
      "/places/same",
      "/people/similar",
      `/tokens/tok_phone_${"0".repeat(32)}/equal`,
    ]) {
      const found = await whoMayCall(
        auth,
        "vault-svc",
        async (headers) =>
          (await app.inject({ method: "POST", url, headers, payload: {} })).statusCode,
      );
      expect(found, url).toEqual({ users: [], services: ["registry-svc"], anonymous: false });
    }
  });
});

it("says which places are the same point, and not where that is", async () => {
  const at = async (value: string) =>
    (
      await post<{ tokens: { token: string }[] }>("/tokens", {
        request_id: uuidV7(),
        country: "KE",
        values: [{ kind: "gps", value }],
      })
    ).body.tokens[0]?.token ?? "";
  const [one, same, near] = [
    await at("-0.060700,34.288100"),
    await at("-0.0607, 34.2881"),
    await at("-0.060701,34.288100"),
  ];
  const { body, text } = await post<{ tokens: string[] }>("/places/same", {
    location_token: one,
    among: [one, same, near],
  });
  expect(body).toEqual({ tokens: [same] });
  const { rows: events } = await pool.query<{ row: string }>(
    "SELECT payload::text AS row FROM outbox",
  );
  const said = [text, ...lines, ...events.map(({ row }) => row)].join("\n");
  expect(said).toContain("vault.places_compared");
  expect(said).not.toMatch(/34\.288|0\.0607/);
  const name_token = await store();
  expect((await post("/places/same", { location_token: name_token, among: [] })).status).toBe(400);
  const unknown = `tok_gps_${"0".repeat(32)}`;
  expect((await post("/places/same", { location_token: unknown, among: [one] })).status).toBe(404);
});

it("finds the other tokens of a number, but never of a name", async () => {
  const phone = async (value: string) =>
    (
      await post<{ tokens: { token: string }[] }>("/tokens", {
        request_id: uuidV7(),
        country: "KE",
        values: [{ kind: "phone", value }],
      })
    ).body.tokens[0]?.token ?? "";
  const [one, same] = [await phone("0708374149"), await phone("+254 708 374 149")];
  await phone("0711111111");
  const equal = async (token: string) => post<{ tokens: string[] }>(`/tokens/${token}/equal`, {});
  expect((await equal(one)).body).toEqual({ tokens: [same] });
  expect((await equal(await store())).status).toBe(400);
  expect((await equal(`tok_phone_${"0".repeat(32)}`)).status).toBe(404);
});
