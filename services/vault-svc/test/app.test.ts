// The real service against a real Vault and Postgres.
import type { Role, ServiceName } from "@uplifta/auth";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { checkVault, provisionVault, rotateKey } from "../../../scripts/lib/vault.ts";
import { buildApp } from "../src/app.ts";
import { KINDS, READERS, type Kind } from "../src/fields.ts";
import { vaultKeys, type Keys } from "../src/keys.ts";
import { keysFrom, migrationSets } from "../src/server.ts";
import { rewrapKeys } from "../src/tokens.ts";

const { url: address, rootToken, serviceToken } = inject("vault");
const lines: string[] = [];
let auth: TestAuth;
let pool: Pool;
let app: App;
const keys = vaultKeys({ address, token: serviceToken });

const appWith = (its: Keys) =>
  buildApp({
    version: "test",
    logger: createLogger({
      service: "vault-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    keys: its,
    authenticate: auth.authenticatorOf("vault-svc"),
  });

beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "vault_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "vault-test", max: 10 });
  app = appWith(keys);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await pool.query("TRUNCATE tokens, requests, outbox");
  lines.length = 0;
});

const PERSON: Record<Kind, string> = {
  phone: "0708 374 149",
  account: "1100 2233 4455",
  national_id: "27654321",
  full_name: "Wanjiku Quillfeather",
  date_of_birth: "1987-06-05",
  gps: "-1.286389,36.817223",
  grievance: "My money did not come in March.  Wanjiku Quillfeather",
  allegation: "The officer asked Wanjiku Quillfeather for 500 shillings",
};
const everything = KINDS.map((kind) => ({ kind, value: PERSON[kind] }));

async function post(url: string, token: string, payload: object, to: App = app) {
  const response = await to.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    text: response.body,
    body: response.json<{
      code?: string;
      value?: string;
      kind?: string;
      tokens: { kind: Kind; token: string }[];
    }>(),
  };
}
const asRegistry = () => auth.serviceToken("registry-svc", "vault-svc");
const store = async (fields: object = {}, to: App = app) =>
  post(
    "/tokens",
    await asRegistry(),
    { request_id: uuidV7(), country: "KE", values: everything, ...fields },
    to,
  );
async function tokenOf(kind: Kind, country = "KE", value = PERSON[kind]): Promise<string> {
  const { body } = await store({ country, values: [{ kind, value }] });
  return body.tokens[0]?.token ?? "";
}
async function lookUp(kind: string, value: string, country = "KE") {
  const { body } = await post("/tokens/lookup", await asRegistry(), { kind, value, country });
  return body.tokens as unknown as string[];
}
const reason = "Back-check call, case 12";
const readAs = async (who: ServiceName | Role, token: string, countries = ["KE"], to: App = app) =>
  post(
    `/tokens/${token}/detokenise`,
    who.endsWith("-svc")
      ? await auth.serviceToken(who as ServiceName, "vault-svc")
      : await auth.userContext({ id: `${who}-1`, roles: [who as Role], countries }, "vault-svc"),
    { reason },
    to,
  );

interface Audited {
  actor: { type: string; id: string };
  action: string;
  target: { id: string };
  reason: string | null;
}
async function audited(action: string): Promise<Audited[]> {
  const { rows } = await pool.query<{ payload: Audited }>(
    "SELECT payload->'payload' AS payload FROM outbox ORDER BY seq",
  );
  return rows.map(({ payload }) => payload).filter((entry) => entry.action === action);
}
/** Everything the service has written down anywhere. */
async function written(): Promise<string> {
  const texts = [...lines];
  for (const table of ["tokens", "requests", "outbox"]) {
    const { rows } = await pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
    texts.push(...rows.map(({ row }) => row));
    // bytea shows as hex: look at the characters too.
    texts.push(
      ...rows.map(({ row }) =>
        Buffer.from(/\\x([0-9a-f]+)/.exec(row)?.[1] ?? "", "hex").toString("latin1"),
      ),
    );
  }
  return texts.join("\n");
}

describe("storing", () => {
  it("gives a token per value, and leaves nothing readable in rows, events or logs", async () => {
    const { status, body } = await store();
    expect(status).toBe(201);
    expect(body.tokens.map(({ kind }) => kind)).toEqual([...KINDS]);
    for (const { kind, token } of body.tokens) {
      expect(token).toMatch(new RegExp(`^tok_${kind}_[0-9a-f]{32}$`));
    }
    const phone = body.tokens[0]?.token ?? "";
    expect((await readAs("verifier", phone)).body.value).toBe("+254708374149");
    const all = await written();
    expect(all).toContain(phone);
    expect(all).not.toMatch(
      /708.?374.?149|1100.?2233|27654321|Wanjiku|Quillfeather|1987-06|286389/,
    );
  });

  it("never gives two values one token, or one ciphertext", async () => {
    const both = [await tokenOf("phone"), await tokenOf("phone")];
    expect(new Set(both).size).toBe(2);
    const { rows } = await pool.query<{ sealed: string; wrapped_key: string }>(
      "SELECT sealed::text, wrapped_key FROM tokens",
    );
    expect(new Set(rows.map((row) => row.sealed)).size).toBe(2);
    expect(new Set(rows.map((row) => row.wrapped_key)).size).toBe(2);
  });

  it("gives the same tokens when asked again, also at the same moment", async () => {
    const request_id = uuidV7();
    const answers = await Promise.all(Array.from({ length: 5 }, () => store({ request_id })));
    for (const { status, body } of answers) {
      expect(status).toBe(201);
      expect(body).toEqual(answers[0]?.body);
    }
    expect((await pool.query("SELECT FROM tokens")).rowCount).toBe(KINDS.length);
    expect(await audited("vault.tokenised")).toHaveLength(KINDS.length);

    const other = await store({ request_id, values: [{ kind: "phone", value: "0711111111" }] });
    expect([other.status, other.body.code]).toEqual([422, "request_id_reused"]);
  });

  it("refuses what is not such a value, without repeating it", async () => {
    const values = [
      { kind: "full_name", value: "Wanjiku" },
      { kind: "phone", value: "0708 Quillfeather" },
    ];
    const { status, body, text } = await store({ values });
    expect([status, body.code]).toEqual([400, "invalid_value"]);
    expect(text).toContain("values[1]");
    expect(text + lines.join("")).not.toContain("Quillfeather");
    expect((await pool.query("SELECT FROM tokens")).rowCount).toBe(0);
  });

  it("keeps words up to three text messages long, and no value longer than 200", async () => {
    const words = (n: number) => "a".repeat(n);
    expect((await store({ values: [{ kind: "grievance", value: words(480) }] })).status).toBe(201);
    for (const values of [
      [{ kind: "grievance", value: words(481) }],
      [{ kind: "allegation", value: "  " }],
      [{ kind: "full_name", value: `Wanjiku ${words(200)}` }],
    ]) {
      expect((await store({ values })).status).toBe(400);
    }
  });
});

describe("looking up", () => {
  it("finds equal values however they are typed, and decrypts nothing", async () => {
    const first = await tokenOf("phone");
    const second = await tokenOf("phone", "KE", "+254708374149");
    await tokenOf("phone", "KE", "0711111111");
    // With this one, opening anything would fail.
    const blind = appWith({ ...keys, unwrap: () => Promise.reject(new Error("decrypted")) });
    const { body } = await post(
      "/tokens/lookup",
      await asRegistry(),
      { kind: "phone", value: "254 708 374 149", country: "KE" },
      blind,
    );
    expect(body.tokens).toEqual([first, second]);
    expect(await lookUp("phone", "0722222222")).toEqual([]);
  });

  it("does not mix kinds, or ID numbers of two countries", async () => {
    const kenyan = await tokenOf("national_id", "KE", "123456789");
    const motswana = await tokenOf("national_id", "BW", "123456789");
    await tokenOf("account", "KE", "123456789");
    expect(await lookUp("national_id", "123456789", "KE")).toEqual([kenyan]);
    expect(await lookUp("national_id", "123456789", "BW")).toEqual([motswana]);
  });

  it("is not offered for names, birth dates and places, and keeps no hash of them", async () => {
    await store();
    const { rows } = await pool.query<{ kind: string }>(
      "SELECT kind FROM tokens WHERE lookup_hash IS NOT NULL ORDER BY position",
    );
    expect(rows.map(({ kind }) => kind)).toEqual(["phone", "account", "national_id"]);
    const { status } = await post("/tokens/lookup", await asRegistry(), {
      kind: "full_name",
      value: PERSON.full_name,
      country: "KE",
    });
    expect(status).toBe(400);
  });
});

describe("reading", () => {
  it("is for exactly those on each field's list, and every attempt is audited", async () => {
    const { body } = await store();
    for (const { kind, token } of body.tokens) {
      await pool.query("TRUNCATE outbox");
      const allowed: string[] = [];
      // All that get past the route; the others are tried below.
      const callers = [
        "payout-svc",
        "notify-svc",
        "verifier",
        "risk_analyst",
        "field_officer",
        "integrity_officer",
      ];
      for (const who of callers) {
        const { status, body: read } = await readAs(who as Role, token);
        if (status === 200) allowed.push(who);
        else expect([status, read.code]).toEqual([403, "field_not_allowed"]);
      }
      const { services, users } = READERS[kind];
      expect(allowed.sort()).toEqual([...services, ...users].sort());
      const ok = await audited("vault.detokenised");
      const refused = await audited("vault.detokenise_refused");
      expect([ok.length, refused.length]).toEqual([
        allowed.length,
        callers.length - allowed.length,
      ]);
      for (const entry of [...ok, ...refused]) {
        expect(entry).toMatchObject({ target: { id: token }, reason });
      }
    }
  });

  it("lets payouts see where money goes, messages see the phone, and neither see more (§5.5)", () => {
    const readable = (service: ServiceName) =>
      KINDS.filter((kind) => READERS[kind].services.includes(service));
    expect(readable("payout-svc")).toEqual(["phone", "account"]);
    expect(readable("notify-svc")).toEqual(["phone"]);
    const services = new Set(KINDS.flatMap((kind) => READERS[kind].services));
    expect([...services].sort()).toEqual(["notify-svc", "payout-svc"]);
  });

  it("of what was said of staff is for integrity officers alone, admins included (D41)", async () => {
    expect(READERS.allegation).toEqual({ services: [], users: ["integrity_officer"] });
    const token = await tokenOf("allegation");
    expect((await readAs("integrity_officer", token)).body.value).toBe(PERSON.allegation);
    for (const who of ["verifier", "risk_analyst", "field_officer"] as const) {
      expect((await readAs(who, token)).status).toBe(403);
    }
    const grievance = await tokenOf("grievance");
    expect((await readAs("integrity_officer", grievance)).status).toBe(403);
    // Spaces are tidied; the words are kept as they were said.
    expect((await readAs("verifier", grievance)).body.value).toBe(
      "My money did not come in March. Wanjiku Quillfeather",
    );
  });

  it("is refused at the door to everyone else", async () => {
    const token = await tokenOf("phone");
    const attempt = (url: string, payload: object) => async (headers: Record<string, string>) =>
      (await app.inject({ method: "POST", url, headers, payload })).statusCode;
    const reading = await whoMayCall(
      auth,
      "vault-svc",
      attempt(`/tokens/${token}/detokenise`, { reason }),
    );
    expect(reading.anonymous).toBe(false);
    expect([...reading.services].sort()).toEqual(["notify-svc", "payout-svc"]);
    for (const role of ["finance_maker", "finance_approver", "auditor", "admin", "donor"]) {
      expect(reading.users).not.toContain(role);
    }
    const registryOnly = { users: [], services: ["registry-svc"], anonymous: false };
    const values = [{ kind: "phone", value: PERSON.phone }];
    expect(
      await whoMayCall(
        auth,
        "vault-svc",
        attempt("/tokens", { request_id: uuidV7(), country: "KE", values }),
      ),
    ).toEqual(registryOnly);
    expect(
      await whoMayCall(
        auth,
        "vault-svc",
        attempt("/tokens/lookup", { kind: "phone", value: PERSON.phone, country: "KE" }),
      ),
    ).toEqual(registryOnly);
  });

  it("is only for the countries someone works in", async () => {
    const token = await tokenOf("phone", "MW", "0991234567");
    const { status, body } = await readAs("verifier", token, ["KE"]);
    expect([status, body.code]).toEqual([403, "out_of_scope"]);
    expect(await audited("vault.detokenise_refused")).toHaveLength(1);
    expect((await readAs("verifier", token, ["MW"])).body.value).toBe("+265991234567");
  });

  it("needs a reason, and is kept in no cache", async () => {
    const token = await tokenOf("phone");
    const caller = await auth.serviceToken("payout-svc", "vault-svc");
    for (const body of [{}, { reason: "  x  " }]) {
      expect((await post(`/tokens/${token}/detokenise`, caller, body)).status).toBe(400);
    }
    expect(await audited("vault.detokenised")).toEqual([]);
    expect((await readAs("payout-svc", token)).headers["cache-control"]).toBe("no-store");
    expect((await readAs("payout-svc", `tok_phone_${"0".repeat(32)}`)).status).toBe(404);
  });

  it("gives nothing if it cannot be audited", async () => {
    const token = await tokenOf("phone");
    await pool.query("ALTER TABLE outbox RENAME TO outbox_gone");
    const { status, text } = await readAs("payout-svc", token);
    await pool.query("ALTER TABLE outbox_gone RENAME TO outbox");
    expect(status).toBe(500);
    expect(text).not.toContain("708374149");
  });

  it("fails if someone moved a value to another token in the database", async () => {
    const [mine, theirs] = [await tokenOf("phone"), await tokenOf("phone", "KE", "0711111111")];
    await pool.query(
      `UPDATE tokens t SET sealed = o.sealed, wrapped_key = o.wrapped_key
         FROM tokens o WHERE t.token = $1 AND o.token = $2`,
      [mine, theirs],
    );
    expect((await readAs("payout-svc", mine)).status).toBe(500);
    expect((await readAs("payout-svc", theirs)).body.value).toBe("+254711111111");
  });
});

describe("Vault's key", () => {
  it("when rotated, re-wraps every data key, and the old version can be retired", async () => {
    const { body } = await store();
    const before = await pool.query<{ sealed: string }>(
      "SELECT sealed::text FROM tokens ORDER BY token",
    );
    const version = await rotateKey(address, rootToken);
    const later = await tokenOf("phone", "KE", "0711111111");

    // Two at once, in small steps: nothing is missed, and nothing is broken.
    const done = await Promise.all([rewrapKeys({ pool, keys }, 2), rewrapKeys({ pool, keys }, 2)]);
    expect(done.reduce((sum, { count }) => sum + count, 0)).toBe(KINDS.length);
    const { rows } = await pool.query("SELECT DISTINCT key_version FROM tokens");
    expect(rows).toEqual([{ key_version: version }]);
    expect((await audited("vault.keys_rewrapped")).length).toBeGreaterThanOrEqual(3);
    const after = await pool.query<{ sealed: string }>(
      "SELECT sealed::text FROM tokens WHERE token <> $1 ORDER BY token",
      [later],
    );
    expect(after.rows).toEqual(before.rows);

    // Vault now refuses the old version, so only re-wrapped keys still open.
    await fetch(`${address}/v1/transit/keys/pii/config`, {
      method: "POST",
      headers: { "x-vault-token": rootToken },
      body: JSON.stringify({ min_decryption_version: version }),
    });
    for (const { kind, token } of body.tokens) {
      const [reader = "risk_analyst"] = READERS[kind].users;
      expect((await readAs(reader, token)).status).toBe(200);
    }
    expect((await rewrapKeys({ pool, keys })).count).toBe(0);
    // The index's key stays, or duplicates would no longer be found.
    expect(await lookUp("phone", PERSON.phone)).toHaveLength(1);
  });

  it("may be used by vault-svc, not changed, and its token renewed", async () => {
    expect(await checkVault(address, serviceToken)).toMatchObject({ ok: true });
    expect((await checkVault(address, rootToken)).detail).toContain("may rotate");
    expect((await checkVault(address, "nonsense")).ok).toBe(false);
    await keys.renewToken();
    expect(await provisionVault(address, rootToken, serviceToken)).toBe(serviceToken);
    expect(await provisionVault(address, rootToken, "an-old-token")).not.toBe("an-old-token");
  });

  it("out of reach: says so, stores nothing and reveals nothing", async () => {
    const token = await tokenOf("phone");
    await pool.query("TRUNCATE outbox");
    const nowhere = { address: "http://127.0.0.1:1", token: serviceToken };
    for (const lost of [nowhere, { address, token: "not-our-token" }]) {
      const down = appWith(vaultKeys(lost));
      const stored = await store({}, down);
      expect([stored.status, stored.body.code]).toEqual([503, "keys_unavailable"]);
      expect(stored.text + lines.join("")).not.toContain(lost.token);
      expect((await readAs("payout-svc", token, [], down)).status).toBe(503);
      expect((await down.inject("/ready")).statusCode).toBe(503);
      await down.close();
    }
    expect((await app.inject("/ready")).statusCode).toBe(200);
    expect((await pool.query("SELECT FROM tokens")).rowCount).toBe(1);
    expect((await pool.query("SELECT FROM outbox")).rowCount).toBe(0);
  });

  it("is found from the environment, whose errors name no value", () => {
    expect(() => keysFrom({})).toThrow("VAULT_TOKEN_VAULT_SVC");
    expect(() => keysFrom({ NODE_ENV: "production", VAULT_TOKEN_VAULT_SVC: "a" })).toThrow(
      "VAULT_ADDR",
    );
    expect(() => keysFrom({ VAULT_TOKEN_VAULT_SVC: "a" })).not.toThrow();
  });
});

describe("comparing", () => {
  const compare = async (token: string, value: string, by?: string) =>
    post(`/tokens/${token}/compare`, by ?? (await asRegistry()), { value });

  it("says how alike two values are, and never what they are", async () => {
    const name = await tokenOf("full_name");
    const alike = await compare(name, "QUILLFEATHER Wanjiku");
    expect([alike.status, alike.text]).toEqual([200, '{"score":100}']);
    const other = await compare(name, "Grace Phiri");
    expect((JSON.parse(other.text) as { score: number }).score).toBeLessThan(70);
    const birth = await tokenOf("date_of_birth");
    expect((await compare(birth, PERSON.date_of_birth)).text).toBe('{"score":100}');
    expect((await compare(birth, "1987-06-06")).text).toBe('{"score":0}');
    const id = await tokenOf("national_id");
    expect((await compare(id, "2765 4321")).text).toBe('{"score":100}');
    expect((await compare(id, "not an id")).status).toBe(400);
    const { rows } = await pool.query<{ row: string }>("SELECT payload::text AS row FROM outbox");
    const compared = rows.filter(({ row }) => row.includes("vault.compared"));
    expect(compared).toHaveLength(5);
    for (const secret of [PERSON.full_name, "QUILLFEATHER", "Grace"]) {
      expect(lines.join("") + JSON.stringify(rows)).not.toContain(secret);
    }
  });

  it("never scores somebody's words, which would let them be guessed", async () => {
    const words = await tokenOf("grievance");
    const { status, body } = await post(`/tokens/${words}/compare`, await asRegistry(), {
      value: PERSON.grievance,
    });
    expect([status, body.code]).toEqual([400, "not_comparable"]);
  });

  it("is for the registry alone", async () => {
    const token = await tokenOf("full_name");
    const found = await whoMayCall(
      auth,
      "vault-svc",
      async (headers) =>
        (
          await app.inject({
            method: "POST",
            url: `/tokens/${token}/compare`,
            headers,
            payload: { value: "Grace Phiri" },
          })
        ).statusCode,
    );
    expect(found).toEqual({ users: [], services: ["registry-svc"], anonymous: false });
  });
});
