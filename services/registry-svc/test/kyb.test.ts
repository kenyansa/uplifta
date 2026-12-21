// Census, enrollment, agents and the lifecycle (§9.1, §9.2).
import { generateKeyPairSync } from "node:crypto";
import { STAFF_ROLES } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { beneficiaryStatus, uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mayGo, type Status } from "../src/lifecycle.ts";
import { ELSEWHERE, HOME, latLngToCell, startHarness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

const cellAround = (place: string, size: number) => {
  const [lat = 0, lng = 0] = place.split(",").map(Number);
  return latLngToCell(lat, lng, size);
};
/** A programme that works around HOME. */
async function programmeAtHome(fields: object = {}): Promise<string> {
  const id = await h.programme(fields);
  const area = { area_id: uuidV7(), name: "Siaya", cells: [cellAround(HOME, 7)] };
  expect((await h.call(h.manager, "POST", `/programmes/${id}/areas`, area)).http).toBe(201);
  return id;
}
const announce = async (id: string) =>
  h.call(h.manager, "POST", `/programmes/${id}/announce`, { version: 1 });
async function counted(programmeId: string, fields: object = {}): Promise<string> {
  const body = h.household(fields);
  const made = await h.call(h.officer, "POST", `/programmes/${programmeId}/households`, body);
  expect(made).toMatchObject({ http: 201, status: "censused", in_census: true });
  return body.beneficiary_id;
}
const enroll = (programmeId: string, id: string, fields: object = {}) =>
  h.call(h.officer, "POST", `/programmes/${programmeId}/enrollments`, h.enrollment(id, fields));
async function enrolled(programmeId: string) {
  const id = await counted(programmeId);
  const made = await enroll(programmeId, id);
  expect(made).toMatchObject({ http: 201, status: "enrolled" });
  return { id, code: made.registration_code };
}
const force = (id: string, status: Status) =>
  h.pool.query("UPDATE beneficiaries SET status = $2 WHERE id = $1", [id, status]);
const reasonsOf = async (id: string) =>
  (await h.person(id)).review_reasons.map(({ reason }) => reason).sort();

describe("the lifecycle", () => {
  it("lets nobody skip a step, go back, or leave an end", () => {
    const path: Status[] = [
      "censused",
      "enrolled",
      "verified",
      "eligible",
      "approved",
      "active",
      "graduated",
    ];
    const aside: Status[] = ["rejected", "on_hold", "flagged", "withdrawn"];
    for (const from of beneficiaryStatus.options) {
      for (const to of beneficiaryStatus.options) {
        const at = path.indexOf(from);
        const open = at !== -1 && from !== "graduated";
        const held = from === "on_hold" || from === "flagged";
        const expected = held
          ? ["rejected", "withdrawn", "enrolled"].includes(to)
          : open && (to === path[at + 1] || aside.includes(to));
        expect(mayGo(from, to, held ? "enrolled" : null), `${from} to ${to}`).toBe(expected);
      }
    }
  });

  it("refuses an illegal change, and changes nothing", async () => {
    const { id } = await enrolled(await programmeAtHome());
    const before = await h.person(id);
    expect(await h.decide(h.manager, id, "approve")).toMatchObject({
      http: 409,
      code: "wrong_status",
    });
    expect(await h.decide(h.manager, id, "graduate")).toMatchObject({ http: 409 });
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ http: 409 });
    expect(await h.person(id)).toEqual(before);
    await h.decide(h.verifier, id, "reject");
    for (const decision of ["hold", "withdraw", "approve"]) {
      expect((await h.decide(h.manager, id, decision)).http, decision).toBe(409);
    }
  });

  it("takes one of two decisions made at one moment, and neither on an old version", async () => {
    const { id } = await enrolled(await programmeAtHome());
    const { version } = await h.person(id);
    const both = await Promise.all([
      h.decide(h.verifier, id, "hold", version),
      h.decide(h.analyst, id, "hold", version),
    ]);
    expect(both.map(({ http }) => http).sort()).toEqual([200, 409]);
    expect(both.find(({ http }) => http === 409)?.code).toBe("version_conflict");
  });

  it("puts somebody back where they were held, and only there", async () => {
    const { id } = await enrolled(await programmeAtHome());
    await force(id, "eligible");
    expect(await h.decide(h.verifier, id, "hold")).toMatchObject({
      status: "on_hold",
      held_from: "eligible",
    });
    expect(await reasonsOf(id)).toEqual(["held_by_staff"]);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({
      status: "eligible",
      held_from: null,
    });
    expect(await reasonsOf(id)).toEqual([]);
    expect(await h.decide(h.manager, id, "approve")).toMatchObject({ status: "approved" });
  });

  it("gives each decision to its roles, and never forward to whoever enrolled them", async () => {
    const { id } = await enrolled(await programmeAtHome());
    const self = h.officer.role;
    await h.decide(h.verifier, id, "hold");
    for (const role of ["verifier", "risk_analyst"] as const) {
      expect(await h.decide({ role, id: self }, id, "release")).toMatchObject({
        http: 403,
        code: "separation_of_duties",
      });
    }
    expect(await h.decide(h.manager, id, "release")).toMatchObject({ http: 403 });
    await h.decide(h.verifier, id, "release");
    await force(id, "eligible");
    expect(await h.decide(h.verifier, id, "approve")).toMatchObject({ http: 403 });
    expect(await h.decide({ role: "programme_manager", id: self }, id, "approve")).toMatchObject({
      code: "separation_of_duties",
    });
    for (const elsewhere of [{ countries: ["MW"] }, { programmes: [uuidV7()] }]) {
      expect(await h.decide({ ...h.manager, ...elsewhere }, id, "approve")).toMatchObject({
        code: "out_of_scope",
      });
    }
  });
});

describe("the census and enrollment", () => {
  it("count a household, then enroll whoever is paid for it", async () => {
    const programme = await programmeAtHome();
    await counted(programme);
    const { id, code } = await enrolled(programme);
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    expect(await h.person(id)).toMatchObject({ status: "enrolled", review_reasons: [] });
    const { rows } = await h.pool.query(
      `SELECT payload->>'type' AS type, payload->'payload'->>'status' AS status,
              payload->'payload'->>'previous_status' AS before, payload->>'aggregate_version' AS v
         FROM outbox WHERE payload->>'type' = 'registry.beneficiary_changed'
            AND message_key = $1 ORDER BY seq`,
      [id],
    );
    const type = "registry.beneficiary_changed";
    expect(rows).toEqual([
      { type, status: "censused", before: null, v: "1" },
      { type, status: "enrolled", before: "censused", v: "2" },
    ]);
  });

  it("flag somebody nobody counted, and wait for a person", async () => {
    const programme = await programmeAtHome();
    const id = uuidV7();
    expect(await enroll(programme, id)).toMatchObject({ http: 422, code: "consent_required" });
    expect((await h.person(id)).http).toBe(404);
    expect(await enroll(programme, id, { consent: h.consent() })).toMatchObject({
      http: 201,
      status: "flagged",
      held_from: "enrolled",
      in_census: false,
    });
    expect(await reasonsOf(id)).toEqual(["not_in_census"]);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ code: "back_check_open" });
    expect((await h.callBack(id)).http).toBe(200);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ status: "enrolled" });
  });

  it("flag whoever was counted too late or lives elsewhere", async () => {
    const programme = await programmeAtHome();
    const outside = await counted(programme, { gps: ELSEWHERE });
    expect(await announce(programme)).toMatchObject({ http: 200, version: 2 });
    expect(await announce(programme)).toMatchObject({ http: 409, code: "already_announced" });
    const late = await counted(programme);
    expect((await enroll(programme, outside, { gps: ELSEWHERE })).status).toBe("flagged");
    expect((await enroll(programme, late)).status).toBe("flagged");
    expect(await reasonsOf(outside)).toEqual(["counted_outside_area", "outside_target_area"]);
    expect(await reasonsOf(late)).toEqual(["counted_after_announcement"]);
  });

  it("do not wait for a census in an emergency, but keep to its area", async () => {
    const programme = await programmeAtHome({ template: "emergency" });
    const consent = h.consent();
    expect((await enroll(programme, uuidV7(), { consent })).status).toBe("enrolled");
    expect((await enroll(programme, uuidV7(), { consent, gps: ELSEWHERE })).status).toBe("flagged");
    const everywhere = await h.programme({ template: "emergency" });
    expect((await enroll(everywhere, uuidV7(), { consent })).status).toBe("enrolled");
  });

  it("can be sent again, also twice at once, and make nothing twice", async () => {
    const programme = await programmeAtHome();
    const house = h.household();
    const path = `/programmes/${programme}/households`;
    const twice = await Promise.all([1, 2].map(() => h.call(h.officer, "POST", path, house)));
    expect(twice.map(({ http }) => http).sort()).toEqual([200, 201]);
    // Which of its unique columns clashes first is a matter of luck, so more than once.
    for (let n = 0; n < 40; n++) {
      const one = h.household();
      const both = await Promise.all([1, 2, 3].map(() => h.call(h.officer, "POST", path, one)));
      expect(both.map(({ http }) => http).sort()).toEqual([200, 200, 201]);
    }
    const body = h.enrollment(house.beneficiary_id);
    const enrollments = `/programmes/${programme}/enrollments`;
    const answers = await Promise.all(
      [1, 2].map(() => h.call(h.officer, "POST", enrollments, body)),
    );
    expect(answers.map(({ http }) => http).sort()).toEqual([200, 201]);
    expect(answers[0]?.registration_code).toBe(answers[1]?.registration_code);
    const changed = { ...body, national_id: "990000124" };
    expect(await h.call(h.officer, "POST", enrollments, changed)).toMatchObject({ http: 409 });
    const another = h.enrollment(house.beneficiary_id);
    expect(await h.call(h.officer, "POST", enrollments, another)).toMatchObject({
      code: "wrong_status",
    });
    const taken = { ...h.household(), beneficiary_id: house.beneficiary_id };
    expect(await h.call(h.officer, "POST", path, taken)).toMatchObject({
      code: "household_conflict",
    });
  });

  it("refuse consent from the future, and areas of no H3 cell", async () => {
    const programme = await programmeAtHome();
    const future = h.household({ consent: h.consent({ given_at: "2099-01-01T00:00:00Z" }) });
    expect(
      await h.call(h.officer, "POST", `/programmes/${programme}/households`, future),
    ).toMatchObject({ http: 422 });
    for (const cells of [["village"], [cellAround(HOME, 4)], [cellAround(HOME, 10)], []]) {
      const area = { area_id: uuidV7(), name: "Nowhere", cells };
      expect((await h.call(h.manager, "POST", `/programmes/${programme}/areas`, area)).http).toBe(
        400,
      );
    }
  });

  it("leave no personal data in the registry, its events or its logs", async () => {
    const { code } = await enrolled(await programmeAtHome());
    await h.register(await h.agent(), h.registration(code));
    expect(h.values.size).toBe(7);
    const kept = [...h.lines];
    for (const table of ["households", "beneficiaries", "payout_instruments", "outbox"]) {
      const { rows } = await h.pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
      kept.push(...rows.map(({ row }) => row));
    }
    for (const value of h.values.values()) expect(kept.join("\n")).not.toContain(value);
  });

  it("show a programme's people in pages", async () => {
    const programme = await programmeAtHome();
    const ids = [];
    for (let n = 0; n < 3; n++) ids.push(await counted(programme));
    const page = (query: string) =>
      h.call(h.officer, "GET", `/programmes/${programme}/beneficiaries?${query}`);
    const first = await page("limit=2");
    const second = await page(`limit=2&after=${first.next ?? ""}`);
    expect(
      [...first.beneficiaries, ...second.beneficiaries].map((each) => each.beneficiary_id),
    ).toEqual([...ids].sort());
    expect(second.next).toBeNull();
    expect((await page("status=enrolled")).beneficiaries).toEqual([]);
  });
});

describe("a payout number", () => {
  it("is registered by an agent's signature, once", async () => {
    const { id, code } = await enrolled(await programmeAtHome());
    const key = await h.agent();
    const body = h.registration(code);
    expect((await h.register(key, body)).http).toBe(201);
    expect((await h.register(key, body)).http).toBe(200);
    expect(await h.person(id)).toMatchObject({
      status: "enrolled",
      payout: { instrument_id: body.registration_id, rail: "airtel-ke" },
    });
    expect(await h.register(key, { ...body, number: "0199000002" })).toMatchObject({
      code: "id_conflict",
    });
    expect(await h.register(key, h.registration("AAAAAAAA"))).toMatchObject({ http: 404 });
  });

  it("cannot be set by any member of staff (§5.4)", async () => {
    const { id, code } = await enrolled(await programmeAtHome());
    await h.agent();
    const { privateKey: ours } = generateKeyPairSync("ed25519");
    for (const role of STAFF_ROLES) {
      const token = await h.auth.userContext(
        { id: role, roles: [role], countries: ["*"], programmes: ["*"] },
        "registry-svc",
      );
      expect(await h.register(ours, h.registration(code), { token }), role).toMatchObject({
        http: 403,
        code: "agent_refused",
      });
    }
    expect((await h.person(id)).payout).toBeNull();
    // Nor is there any other request that takes one.
    const changes = [...h.app.access.keys()].filter((route) => !route.startsWith("GET")).sort();
    expect(changes).toEqual([
      "POST /agents",
      "POST /agents/:id/decisions",
      "POST /back-checks/:id/results",
      "POST /beneficiaries/:id/decisions",
      "POST /beneficiaries/:id/verify",
      // A search changes nothing: a POST so that the number is in no address.
      "POST /beneficiaries/search",
      // Who calls: a question by a number, like a search (§9.2 KYB-7).
      "POST /callers",
      // Field records are households and enrollments, as on the routes above.
      "POST /devices",
      "POST /devices/:id/revoke",
      // Grievances hold and release payouts, and never touch where they go.
      "POST /grievances",
      "POST /grievances/:id/hold",
      "POST /grievances/:id/resolve",
      "POST /grievances/:id/take",
      "POST /held/:id/decisions",
      "POST /payout-numbers",
      "POST /programmes",
      "POST /programmes/:id/announce",
      "POST /programmes/:id/areas",
      "POST /programmes/:id/cycles",
      "POST /programmes/:id/eligibility",
      "POST /programmes/:id/enrollments",
      "POST /programmes/:id/households",
      "POST /programmes/:id/rule-sets",
      "POST /sync/files",
      "POST /sync/records",
      "PUT /programmes/:id/checks",
      "PUT /sync/files/:id/parts/:n",
    ]);
  });

  it("is refused if any part of it was not signed, or the agent may not", async () => {
    const { id, code } = await enrolled(await programmeAtHome());
    const key = await h.agent();
    const signed = h.registration(code);
    const refused = { http: 403, code: "agent_refused" };
    for (const change of [
      { number: "0199000009" },
      { rail: "mpesa-ke" as const },
      { registration_id: uuidV7() },
      { agent_id: "agent-ke-2" },
    ]) {
      expect(await h.register(key, { ...signed, ...change }, { signed })).toMatchObject(refused);
    }
    await h.pool.query("UPDATE agents SET status = 'suspended'");
    expect(await h.register(key, signed)).toMatchObject(refused);
    expect((await h.person(id)).payout).toBeNull();
  });

  it("is only for people and rails of the agent's country", async () => {
    const { code } = await enrolled(await programmeAtHome());
    const abroad = await h.agent("agent-mw-1", "MW");
    const body = h.registration(code, { agent_id: "agent-mw-1", rail: "airtel-mw" });
    expect((await h.register(abroad, body)).http).toBe(404);
    const here = await h.agent();
    expect(await h.register(here, h.registration(code, { rail: "airtel-mw" }))).toMatchObject({
      code: "wrong_rail",
    });
    expect(await h.register(here, h.registration(code, { rail: "bank-ke" }))).toMatchObject({
      code: "wrong_bank_code",
    });
  });

  it("stops payments when it replaces one that was already checked (EGR-4)", async () => {
    const programme = await programmeAtHome();
    const { id, code } = await enrolled(programme);
    const key = await h.agent();
    await h.register(key, h.registration(code));
    // Before anybody checked it, a mistake is simply put right.
    await h.register(key, h.registration(code, { number: "0199000002" }));
    expect((await h.person(id)).status).toBe("enrolled");
    await force(id, "approved");
    const body = h.registration(code, { number: "0199000003" });
    expect((await h.register(key, body)).http).toBe(201);
    expect(await h.person(id)).toMatchObject({
      status: "on_hold",
      held_from: "approved",
      payout: { instrument_id: body.registration_id },
    });
    expect(await reasonsOf(id)).toEqual(["number_changed"]);
    const { rows } = await h.pool.query("SELECT FROM payout_instruments WHERE active");
    expect(rows).toHaveLength(1);
    await h.decide(h.verifier, id, "withdraw");
    expect(await h.register(key, h.registration(code))).toMatchObject({ code: "wrong_status" });
  });
});

describe("an agent", () => {
  const proposal = (fields: object = {}) => ({
    agent_id: "agent-ke-new",
    country: "KE",
    public_key: generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64"),
    ...fields,
  });
  const decideOn = (who: Parameters<Harness["call"]>[0], decision: string, version: number) =>
    h.call(who, "POST", "/agents/agent-ke-new/decisions", {
      decision,
      version,
      reason: "Visited the shop",
    });

  it("is proposed by one person, approved by another, and can be suspended for good", async () => {
    const body = proposal();
    expect(await h.call(h.manager, "POST", "/agents", body)).toMatchObject({
      http: 201,
      status: "proposed",
    });
    expect((await h.call(h.manager, "POST", "/agents", body)).http).toBe(200);
    expect(await h.call(h.manager, "POST", "/agents", proposal())).toMatchObject({ http: 409 });
    const same = { role: "risk_analyst", id: h.manager.role } as const;
    expect(await decideOn(same, "approve", 1)).toMatchObject({ code: "separation_of_duties" });
    expect(await decideOn(h.analyst, "approve", 1)).toMatchObject({ status: "approved" });
    expect(await decideOn(h.analyst, "suspend", 1)).toMatchObject({ code: "version_conflict" });
    expect(await decideOn(h.analyst, "suspend", 2)).toMatchObject({ status: "suspended" });
    expect(await decideOn(h.analyst, "approve", 3)).toMatchObject({ code: "wrong_status" });
  });

  it("needs an Ed25519 public key", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64");
    for (const public_key of ["key", rsa.slice(0, 199)]) {
      expect((await h.call(h.manager, "POST", "/agents", proposal({ public_key }))).http).toBe(400);
    }
  });
});

it("is open to these roles only", async () => {
  const id = uuidV7();
  const staff = ["field_officer", "verifier", "programme_manager", "risk_analyst", "auditor"];
  const expected: [string, string, string[]][] = [
    ["POST", `/programmes/${id}/areas`, ["programme_manager"]],
    ["POST", `/programmes/${id}/announce`, ["programme_manager"]],
    ["POST", `/programmes/${id}/households`, ["field_officer"]],
    ["POST", `/programmes/${id}/enrollments`, ["field_officer"]],
    ["GET", `/programmes/${id}/beneficiaries`, staff],
    ["GET", `/beneficiaries/${id}`, staff],
    ["POST", `/beneficiaries/${id}/decisions`, ["verifier", "programme_manager", "risk_analyst"]],
    ["POST", "/agents", ["programme_manager", "admin"]],
    ["POST", "/agents/nobody/decisions", ["risk_analyst"]],
  ];
  for (const [method, url, users] of expected) {
    const found = await whoMayCall(h.auth, "registry-svc", async (headers) => {
      const request = { method: method as "GET", url, headers };
      return (await h.app.inject(method === "GET" ? request : { ...request, payload: {} }))
        .statusCode;
    });
    expect(found, `${method} ${url}`).toEqual({
      users: STAFF_ROLES.filter((role) => users.includes(role)),
      services: [],
      anonymous: false,
    });
  }
});
