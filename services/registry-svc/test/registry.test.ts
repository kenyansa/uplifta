import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { STAFF_ROLES, type Role } from "@uplifta/auth";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { PAYOUT_CURRENCY, RAILS, uuidV7, type Rail } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { DEMO } from "../seed/people.ts";
import { seedRegistry } from "../seed/seed.ts";
import { buildApp } from "../src/app.ts";
import { httpAccountNames, httpIdRegistry } from "../src/checks.ts";
import { httpLedger } from "../src/ledger.ts";
import { openAccounts } from "../src/programmes.ts";
import { migrationSets } from "../src/server.ts";
import { httpVault } from "../src/vault.ts";
import { standInFiles } from "./harness.ts";

const lines: string[] = [];
const logger = createLogger({
  service: "registry-svc",
  destination: { write: (line: string) => lines.push(line) },
});
/** Stand-ins. The real ones: ledger-svc and vault-svc's own tests, and `npm run seed:demo`. */
const ledger = {
  down: false,
  opened: new Map<string, string>(),
  openProgramme(id: string, country: string) {
    if (this.down) return Promise.reject(new Error("down"));
    this.opened.set(id, country);
    return Promise.resolve();
  },
};
const vault = {
  ...standInFiles().methods,
  asked: 0,
  tokenise(requestId: string, _country: string, values: readonly { kind: string }[]) {
    this.asked++;
    const token = (kind: string) =>
      `tok_${kind}_${createHash("sha256")
        .update(requestId + kind)
        .digest("hex")
        .slice(0, 32)}`;
    return Promise.resolve(values.map(({ kind }) => token(kind)));
  },
  compare: () => Promise.resolve(100),
  equal: () => Promise.resolve([]),
  lookUp: () => Promise.resolve([]),
  samePlace: () => Promise.resolve([]),
  similar: () => Promise.resolve({ similar: [], complete: true }),
};
/** Whom the seed made known to the ID registers. */
const register = { kept: new Set<string>() };
const keepPerson = ({ nationalId }: { nationalId: string }) => {
  register.kept.add(nationalId);
  return Promise.resolve();
};
const nobody = { find: () => Promise.reject(new Error("not asked here")) };

let auth: TestAuth;
let pool: Pool;
let app: App;
beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "registry_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "registry-test", max: 10 });
  app = buildApp({
    version: "test",
    logger,
    pool,
    ledger,
    vault,
    idRegistry: nobody,
    accountNames: nobody,
    simSwaps: nobody,
    authenticate: auth.authenticatorOf("registry-svc"),
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await pool.query(
    `TRUNCATE grievances, eligibility_decisions, eligibility_rule_sets, duplicate_candidates, back_checks, id_checks, payout_instruments, agents, consents, review_reasons, beneficiaries, households,
              programme_areas, programme_cycles, programmes, outbox, sync_feed, beneficiary_photos,
              record_files, field_files, record_revisions, field_records, devices, beneficiary_history`,
  );
  ledger.down = false;
  ledger.opened.clear();
  vault.asked = 0;
  lines.length = 0;
});

interface Body {
  code?: string;
  ready?: boolean;
  payees: {
    beneficiary_id: string;
    rail: string;
    number_token: string;
    number_changed_at: string | null;
  }[];
  programmes: { programme_id: string }[];
  next: string | null;
}
interface Who {
  role?: Role;
  countries?: string[];
  programmes?: string[];
}
async function call(
  who: Who | "payout-svc",
  method: "GET" | "POST",
  url: string,
  payload?: object,
) {
  const token =
    who === "payout-svc"
      ? await auth.serviceToken(who, "registry-svc")
      : await auth.userContext(
          {
            id: "manager-1",
            roles: [who.role ?? "programme_manager"],
            countries: who.countries ?? ["KE"],
            programmes: who.programmes ?? ["*"],
          },
          "registry-svc",
        );
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: response.statusCode, body: response.json<Body>() };
}
const programme = (fields: object = {}) => ({
  programme_id: uuidV7(),
  name: `Programme ${uuidV7()}`,
  country: "KE",
  ...fields,
});
const cycle = (fields: object = {}) => ({
  cycle_id: uuidV7(),
  name: "January 2027",
  amount: { amount_minor: "300000", currency: "KES" },
  pay_on: "2027-01-15",
  ...fields,
});
async function made(fields: object = {}): Promise<string> {
  const body = programme(fields);
  expect((await call({}, "POST", "/programmes", body)).status).toBe(201);
  return body.programme_id;
}
const audited = async () => {
  const { rows } = await pool.query<{ action: string; actor: { type: string; id: string } }>(
    `SELECT payload->'payload'->>'action' AS action, payload->'payload'->'actor' AS actor
       FROM outbox ORDER BY seq`,
  );
  return rows;
};

describe("a programme", () => {
  it("is made once, opens its ledger accounts, and is audited", async () => {
    const body = programme();
    const first = await call({}, "POST", "/programmes", body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ ...body, currency: "KES", ready: true });
    const again = await call({}, "POST", "/programmes", body);
    expect([again.status, again.body]).toEqual([200, first.body]);
    expect([...ledger.opened]).toEqual([[body.programme_id, "KE"]]);
    expect(await audited()).toEqual([
      { action: "programme.created", actor: { type: "user", id: "manager-1" } },
    ]);
  });

  it("cannot take over another's id or name", async () => {
    const body = programme({ name: "Siaya" });
    await call({}, "POST", "/programmes", body);
    const codes = [
      await call({}, "POST", "/programmes", { ...body, name: "Other" }),
      await call({}, "POST", "/programmes", programme({ name: "SIAYA" })),
    ].map(({ status, body: { code } }) => [status, code]);
    expect(codes).toEqual([
      [409, "programme_conflict"],
      [409, "name_taken"],
    ]);
    expect((await pool.query("SELECT FROM programmes")).rowCount).toBe(1);
  });

  it("is made while the ledger is down, and gets its accounts later", async () => {
    ledger.down = true;
    const body = programme();
    const { status, body: shown } = await call({}, "POST", "/programmes", body);
    expect([status, shown.ready]).toEqual([201, false]);
    await openAccounts(pool, ledger, logger);
    ledger.down = false;
    await openAccounts(pool, ledger, logger);
    expect(ledger.opened.has(body.programme_id)).toBe(true);
    expect((await call({}, "GET", `/programmes/${body.programme_id}`)).body.ready).toBe(true);
    ledger.opened.clear();
    await openAccounts(pool, ledger, logger);
    expect(ledger.opened.size).toBe(0);
  });

  it("is made, changed and seen only by those who work there", async () => {
    const here = await made();
    const refused = { status: 403, body: { code: "out_of_scope" } };
    const elsewhere = { countries: ["MW"] };
    const other = { programmes: [uuidV7()] };
    for (const who of [elsewhere, other]) {
      expect(await call(who, "POST", "/programmes", programme())).toMatchObject(refused);
      expect(await call(who, "POST", `/programmes/${here}/cycles`, cycle())).toMatchObject(refused);
      expect(await call(who, "GET", `/programmes/${here}`)).toMatchObject(refused);
      expect(await call(who, "GET", `/programmes/${here}/cycles`)).toMatchObject(refused);
      expect((await call(who, "GET", "/programmes")).body.programmes).toEqual([]);
    }
    const mine = await call({ programmes: [here] }, "GET", "/programmes");
    expect(mine.body.programmes).toMatchObject([{ programme_id: here }]);
  });
});

describe("a cycle", () => {
  it("is made once, in whole units of the programme's own currency", async () => {
    const id = await made();
    const body = cycle();
    const post = (with_: object) => call({}, "POST", `/programmes/${id}/cycles`, with_);
    const first = await post(body);
    expect(first).toMatchObject({ status: 201, body: { ...body, programme_id: id } });
    expect(await post(body)).toEqual({ ...first, status: 200 });

    const wrong = async (fields: object) => {
      const { status, body: answer } = await post({ ...cycle({ name: "Another" }), ...fields });
      return [status, answer.code];
    };
    const amount = (amount_minor: string, currency = "KES") => ({
      amount: { amount_minor, currency },
    });
    expect(await wrong(amount("300000", "UGX"))).toEqual([422, "wrong_currency"]);
    expect(await wrong(amount("300050"))).toEqual([422, "not_a_whole_amount"]);
    expect(await wrong(amount("0"))).toEqual([400, "validation_failed"]);
    expect(await wrong({ pay_on: "2027-02-30" })).toEqual([400, "validation_failed"]);
    expect(await wrong({ name: "JANUARY 2027" })).toEqual([409, "name_taken"]);
    expect(await wrong({ ...body, ...amount("400000") })).toEqual([409, "cycle_conflict"]);
    expect((await pool.query("SELECT FROM programme_cycles")).rowCount).toBe(1);
    expect((await audited()).map(({ action }) => action)).toEqual([
      "programme.created",
      "programme_cycle.created",
    ]);
    expect((await call({}, "POST", `/programmes/${uuidV7()}/cycles`, cycle())).status).toBe(404);
  });
});

it("says who may call what: staff look, one role makes, only payouts get payees", async () => {
  const id = await made();
  const one = cycle();
  await call({}, "POST", `/programmes/${id}/cycles`, one);
  const asking = (method: "GET" | "POST", url: string) =>
    whoMayCall(
      auth,
      "registry-svc",
      async (headers) =>
        (
          await app.inject({
            method,
            url,
            headers,
            ...(method === "POST" ? { payload: {} } : {}),
          })
        ).statusCode,
    );
  for (const url of ["/programmes", `/programmes/${id}/cycles`]) {
    expect(await asking("POST", url), url).toEqual({
      users: ["programme_manager"],
      services: [],
      anonymous: false,
    });
  }
  const looking = await asking("GET", "/programmes");
  expect([...looking.users].sort()).toEqual([...STAFF_ROLES].sort());
  expect(looking).toMatchObject({ services: ["payout-svc"], anonymous: false });
  expect(await asking("GET", `/cycles/${one.cycle_id}/payees`)).toEqual({
    users: [],
    services: ["payout-svc"],
    anonymous: false,
  });
  expect(await asking("GET", `/beneficiaries/${id}/contact`)).toEqual({
    users: [],
    services: ["notify-svc"],
    anonymous: false,
  });
});

it("says how to write to somebody, as a token, and to nobody else", async () => {
  await seedRegistry({ pool, vault, ledger, logger, keepPerson });
  const { rows } = await pool.query<{ id: string; language: string; token: string }>(
    `SELECT b.id, b.language, i.number_token AS token FROM beneficiaries b
       JOIN payout_instruments i ON i.beneficiary_id = b.id AND i.active LIMIT 1`,
  );
  const [one] = rows;
  if (one === undefined) throw new Error("nobody");
  const ask = async (id: string) =>
    app.inject({
      url: `/beneficiaries/${id}/contact`,
      headers: { authorization: `Bearer ${await auth.serviceToken("notify-svc", "registry-svc")}` },
    });
  const contact = async () => (await ask(one.id)).json<object>();
  expect(await contact()).toEqual({ language: one.language, phone_token: one.token });
  // Paid to a bank: the number is an account, and no phone.
  await pool.query(
    `UPDATE payout_instruments SET rail = 'bank-' || lower(country), bank_code = '01',
            number_token = 'tok_account_' || repeat('b', 32) WHERE beneficiary_id = $1`,
    [one.id],
  );
  expect(await contact()).toEqual({ language: one.language, phone_token: null });
  expect((await ask(uuidV7())).statusCode).toBe(404);
});

describe("the demo seed", () => {
  const seed = () => seedRegistry({ pool, vault, ledger, logger, keepPerson });
  const [kenya, malawi] = DEMO;
  if (kenya === undefined || malawi === undefined) throw new Error("no demo");
  const approved = ({ people }: typeof kenya) =>
    people.filter(({ status }) => status === "approved").map(({ id }) => id);

  async function payeesOf(cycleId: string, limit = 7) {
    const found: Body["payees"] = [];
    let after = "";
    for (;;) {
      const { body } = await call(
        "payout-svc",
        "GET",
        `/cycles/${cycleId}/payees?limit=${String(limit)}${after}`,
      );
      found.push(...body.payees);
      if (body.next === null) return found;
      after = `&after=${body.next}`;
    }
  }

  it("makes two programmes with approved beneficiaries, whom a cycle pays and nobody else", async () => {
    expect(await seed()).toBe(kenya.people.length + malawi.people.length);
    expect([...ledger.opened.values()]).toEqual(["KE", "MW"]);
    for (const demo of [kenya, malawi]) {
      const ids = approved(demo);
      expect(ids.length).toBeGreaterThanOrEqual(20);
      expect(demo.people.length).toBeGreaterThan(ids.length);
      const found = await payeesOf(demo.cycle.id);
      expect(found.map((payee) => payee.beneficiary_id)).toEqual([...ids].sort());
      for (const { rail, number_token } of found) {
        expect(RAILS[rail as keyof typeof RAILS].country).toBe(demo.programme.country);
        expect(number_token).toMatch(/^tok_phone_/);
      }
      // A page that is exactly full is still the last one.
      const full = `/cycles/${demo.cycle.id}/payees?limit=${String(ids.length)}`;
      expect((await call("payout-svc", "GET", full)).body.next).toBeNull();
      const { body } = await call("payout-svc", "GET", `/cycles/${demo.cycle.id}`);
      expect(body).toMatchObject({
        payees: ids.length,
        total: {
          amount_minor: String(demo.cycle.amount.amount * BigInt(ids.length)),
          currency: PAYOUT_CURRENCY[demo.programme.country],
        },
      });
    }
  });

  it("says of one person whether they are to be paid now, and where", async () => {
    await seed();
    const [listed] = await payeesOf(kenya.cycle.id);
    const ask = async (id: string, cycle = kenya.cycle.id) =>
      (await call("payout-svc", "GET", `/cycles/${cycle}/payees/${id}`)).body as unknown;
    expect(await ask(listed?.beneficiary_id ?? "")).toEqual({ payee: listed });
    const waiting = kenya.people.find(({ status }) => status !== "approved");
    expect(await ask(waiting?.id ?? "")).toEqual({ payee: null });
    expect(await ask(uuidV7())).toEqual({ payee: null });
    expect(await ask(listed?.beneficiary_id ?? "", malawi.cycle.id)).toEqual({ payee: null });
  });

  it("adds nothing the second time, and audits every record once", async () => {
    await seed();
    const asked = vault.asked;
    const before = await audited();
    const people = kenya.people.length + malawi.people.length;
    expect(before).toHaveLength(2 + 2 + 2 * people);
    expect(register.kept.size).toBe(people);
    expect(await seed()).toBe(0);
    expect(vault.asked).toBe(asked);
    expect(await audited()).toEqual(before);
  });

  it("is of people who differ, and leaves nothing about them outside the vault", async () => {
    await seed();
    const people = [...kenya.people, ...malawi.people];
    for (const field of ["id", "phone", "nationalId", "fullName"] as const) {
      expect(new Set(people.map((person) => person[field])).size, field).toBe(people.length);
    }
    const stored = [...lines];
    for (const table of ["beneficiaries", "payout_instruments", "outbox"]) {
      const { rows } = await pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
      stored.push(...rows.map(({ row }) => row));
    }
    const all = stored.join("\n");
    for (const person of people) {
      for (const value of [person.fullName, person.phone, person.nationalId, person.dateOfBirth]) {
        expect(all).not.toContain(value);
      }
    }
  });

  it("is paid to only while approved or active, and with a number in use", async () => {
    await seed();
    const [first = "", second = "", third = ""] = approved(malawi);
    await pool.query("UPDATE beneficiaries SET status = 'flagged' WHERE id = $1", [first]);
    await pool.query("UPDATE beneficiaries SET status = 'active' WHERE id = $1", [second]);
    await pool.query("UPDATE payout_instruments SET active = false WHERE beneficiary_id = $1", [
      third,
    ]);
    const found = (await payeesOf(malawi.cycle.id)).map((payee) => payee.beneficiary_id);
    expect(found).toContain(second);
    expect(found).not.toContain(first);
    expect(found).not.toContain(third);
    expect(found).toHaveLength(approved(malawi).length - 2);
  });
});

it("says when a payout number replaced another, for the risk rules", async () => {
  await seedRegistry({ pool, vault, ledger, logger, keepPerson });
  const cycleId = DEMO[0]?.cycle.id ?? "";
  const ask = async () =>
    (await call("payout-svc", "GET", `/cycles/${cycleId}/payees`)).body.payees;
  const [changed] = await ask();
  await pool.query("UPDATE payout_instruments SET active = false WHERE beneficiary_id = $1", [
    changed?.beneficiary_id,
  ]);
  await pool.query(
    `INSERT INTO payout_instruments (id, beneficiary_id, country, rail, number_token, agent_id,
                                     created_at)
     VALUES ($1, $2, 'KE', 'mpesa-ke', $3, 'agent-ke-siaya-1', '2026-12-10T08:00:00Z')`,
    [uuidV7(), changed?.beneficiary_id, `tok_phone_${"a".repeat(32)}`],
  );
  const after = await ask();
  expect(after.map((payee) => payee.number_changed_at)).toEqual(
    after.map((_, n) => (n === 0 ? "2026-12-10T08:00:00.000Z" : null)),
  );
  expect(after[0]?.number_token).toBe(`tok_phone_${"a".repeat(32)}`);
});

describe("the database itself refuses", () => {
  const insert = async (table: string, fields: Record<string, unknown>) => {
    const names = Object.keys(fields);
    await pool.query(
      `INSERT INTO ${table} (${names.join(", ")})
       VALUES (${names.map((_, n) => `$${String(n + 1)}`).join(", ")})`,
      Object.values(fields),
    );
  };
  const tok = (kind: string) => `tok_${kind}_${uuidV7().replaceAll("-", "")}`;
  const person = (programme_id: string, fields: object = {}) => ({
    id: uuidV7(),
    programme_id,
    country: "KE",
    status: "approved",
    language: "sw",
    full_name_token: tok("full_name"),
    national_id_token: tok("national_id"),
    date_of_birth_token: tok("date_of_birth"),
    ...fields,
  });
  const number = (beneficiary_id: string, fields: object = {}) => ({
    id: uuidV7(),
    beneficiary_id,
    country: "KE",
    rail: "mpesa-ke",
    number_token: tok("phone"),
    agent_id: "agent-1",
    ...fields,
  });

  it("personal data, a person in another country's programme, and unknown states", async () => {
    const id = await made();
    await insert("beneficiaries", person(id));
    for (const fields of [
      { full_name_token: "Wanjiku Njeri" },
      { national_id_token: "27654321" },
      { date_of_birth_token: tok("phone") },
      { country: "MW" },
      { status: "paid" },
    ]) {
      await expect(insert("beneficiaries", person(id, fields))).rejects.toThrow(/violates/);
    }
  });

  it("a second number in use, a rail of another country, and a raw number", async () => {
    await pool.query(
      `INSERT INTO agents (id, country, public_key, status, proposed_by, approved_by)
       VALUES ('agent-1', 'KE', 'key', 'approved', 'a', 'b')`,
    );
    const someone = person(await made());
    await insert("beneficiaries", someone);
    await insert("payout_instruments", number(someone.id));
    await expect(insert("payout_instruments", number(someone.id))).rejects.toThrow(
      "payout_instruments_active",
    );
    for (const fields of [
      { rail: "airtel-mw" },
      { number_token: "254708374149" },
      { rail: "bank-ke", number_token: tok("account") },
      { rail: "bank-ke", bank_code: "01" },
      { bank_code: "01" },
      { agent_id: null },
      { agent_id: "nobody-knows" },
    ]) {
      await expect(
        insert("payout_instruments", number(someone.id, { active: false, ...fields })),
      ).rejects.toThrow(/violates/);
    }
    await insert(
      "payout_instruments",
      number(someone.id, {
        active: false,
        rail: "bank-ke",
        number_token: tok("account"),
        bank_code: "01",
      }),
    );
  });
});

describe("the calls to the other services", () => {
  async function answering(
    status: number,
    body: string,
    ask: (baseUrl: string) => Promise<unknown>,
  ) {
    const heard: { request: IncomingMessage; body: string }[] = [];
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString()));
      request.on("end", () => {
        heard.push({ request, body: text });
        response.writeHead(status, { "content-type": "application/json" }).end(body);
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      return { result: await ask(`http://127.0.0.1:${String(port)}`), heard: heard[0] };
    } finally {
      server.close();
    }
  }
  const token = () => Promise.resolve("t");
  const id = uuidV7();

  it("open accounts, and take nothing but a yes for a yes", async () => {
    const open = (baseUrl: string) => httpLedger({ baseUrl, token }).openProgramme(id, "KE");
    const { heard } = await answering(200, "{}", open);
    expect([heard?.request.method, heard?.request.url, heard?.body]).toEqual([
      "PUT",
      `/programmes/${id}/accounts`,
      '{"country":"KE"}',
    ]);
    await expect(answering(409, "{}", open)).rejects.toThrow("HTTP 409");
  });

  it("ask a rail for the name on a number as every rail writes it", async () => {
    const ask = async (rail: Rail, number: string, bankCode: string | null = null) =>
      (
        await answering(200, '{"account":"found","name":"Achieng"}', (baseUrl) =>
          httpAccountNames({ baseUrl, token }).find({ rail, number, bankCode }),
        )
      ).heard?.body;
    for (const typed of ["0199 000 001", "254199000001", "+254 199-000-001", "199000001"]) {
      expect(await ask("airtel-ke", typed)).toBe('{"rail":"airtel-ke","phone":"+254199000001"}');
    }
    expect(await ask("orange-bw", "71234567")).toBe('{"rail":"orange-bw","phone":"+26771234567"}');
    expect(await ask("bank-ke", "0100 ab-22", "01")).toBe(
      '{"rail":"bank-ke","account":"0100AB22","bank_code":"01"}',
    );
    await expect(
      answering(503, '{"code":"rail_unavailable"}', (baseUrl) =>
        httpAccountNames({ baseUrl, token }).find({
          rail: "airtel-ke",
          number: "1",
          bankCode: null,
        }),
      ),
    ).rejects.toThrow("HTTP 503");
  });

  it("ask the register for an ID, and the vault for a score", async () => {
    const find = (baseUrl: string) => httpIdRegistry({ baseUrl, token }).find("KE", "990000123");
    const known = '{"person":{"full_name":"Achieng","date_of_birth":"1987-06-05"}}';
    const { result, heard } = await answering(200, known, find);
    expect(result).toEqual({ fullName: "Achieng", dateOfBirth: "1987-06-05" });
    expect(heard?.request.url).toBe("/id-registries/KE/lookups");
    expect((await answering(200, '{"person":null}', find)).result).toBeNull();
    const compare = (baseUrl: string) => httpVault({ baseUrl, token }).compare("tok_x", "Achieng");
    expect((await answering(200, '{"score":87}', compare)).result).toBe(87);
    await expect(answering(200, '{"score":870}', compare)).rejects.toThrow();
  });

  it("take tokens only for what was sent, and keep it out of errors", async () => {
    const send = (baseUrl: string) =>
      httpVault({ baseUrl, token }).tokenise(id, "KE", [{ kind: "full_name", value: "Wanjiku" }]);
    const good = '{"tokens":[{"kind":"full_name","token":"tok_full_name_1"}]}';
    expect((await answering(201, good, send)).result).toEqual(["tok_full_name_1"]);
    const mixed = good.replace('"kind":"full_name"', '"kind":"phone"');
    await expect(answering(201, mixed, send)).rejects.toThrow("other tokens");
    await expect(answering(201, '{"tokens":[]}', send)).rejects.toThrow("other tokens");
    const refusal = '{"code":"invalid_value","detail":"Wanjiku"}';
    await expect(answering(400, refusal, send)).rejects.toThrow(/refused: invalid_value$/);
  });
});
