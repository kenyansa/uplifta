// Verification and back-checks (§9.2 KYB-4).
import { STAFF_ROLES } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NAME, startHarness, type Harness, type Who } from "./harness.ts";

const ID = "990000123";
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

/** Somebody enrolled in an emergency programme, so that nothing but the checks can hold them. */
async function enrolled(programme?: string) {
  const at = programme ?? (await h.programme({ template: "emergency" }));
  const id = uuidV7();
  const body = h.enrollment(id, { consent: h.consent() });
  const made = await h.call(h.officer, "POST", `/programmes/${at}/enrollments`, body);
  expect(made).toMatchObject({ http: 201, status: "enrolled" });
  return { programme: at, id, code: made.registration_code };
}
async function withNumber(programme?: string) {
  const person = await enrolled(programme);
  const key = await h.agent(`agent-${person.id.slice(-12)}`);
  const body = h.registration(person.code, { agent_id: `agent-${person.id.slice(-12)}` });
  expect((await h.register(key, body)).http).toBe(201);
  return { ...person, key, body };
}
const verify = async (id: string, who: Who = h.verifier, national_id = ID, version?: number) =>
  h.call(who, "POST", `/beneficiaries/${id}/verify`, {
    national_id,
    version: version ?? (await h.person(id)).version,
  });
const reasonsOf = async (id: string) =>
  (await h.person(id)).review_reasons.map(({ reason }) => reason).sort();
const checks = async (programme: string, fields: object) => {
  const { version } = await h.call(h.manager, "GET", `/programmes/${programme}`);
  return h.call(h.manager, "PUT", `/programmes/${programme}/checks`, {
    back_check_percent: 10,
    min_name_score: 85,
    version,
    ...fields,
  });
};
const toCall = async (programme: string, who: Who) =>
  (await h.call(who, "GET", `/programmes/${programme}/back-checks`)).back_checks;

describe("verifying", () => {
  it("takes the ID register, the birth date and the rail's name", async () => {
    const { id } = await withNumber();
    expect((await h.person(id)).payout?.name_check).toBe("match");
    expect(await verify(id)).toMatchObject({
      http: 200,
      status: "verified",
      verified_by: h.verifier.role,
    });
    expect(await verify(id)).toMatchObject({ http: 409, code: "wrong_status" });
  });

  it("is never done by whoever enrolled or counted them", async () => {
    const { id, programme } = await withNumber();
    const self: Who = { role: "verifier", id: h.officer.role };
    const refused = { http: 403, code: "separation_of_duties" };
    expect(await verify(id, self)).toMatchObject(refused);
    const house = h.household();
    const counter: Who = { role: "field_officer", id: "counter" };
    await h.call(counter, "POST", `/programmes/${programme}/households`, house);
    const body = h.enrollment(house.beneficiary_id);
    const { registration_code } = await h.call(
      h.officer,
      "POST",
      `/programmes/${programme}/enrollments`,
      body,
    );
    expect(await verify(house.beneficiary_id, { role: "verifier", id: "counter" })).toMatchObject(
      refused,
    );
    const queue = async (who: Who) =>
      (await h.call(who, "GET", `/programmes/${programme}/verifications`)).beneficiaries.map(
        ({ beneficiary_id }) => beneficiary_id,
      );
    expect(await queue(self)).toEqual([]);
    // Whoever has no payout number yet is not ready.
    expect(await queue(h.verifier)).toEqual([id]);
    await h.register(await h.agent(), h.registration(registration_code));
    expect(await queue(h.verifier)).toEqual([id, house.beneficiary_id].sort());
    expect(await queue({ role: "verifier", id: "counter" })).toEqual([id]);
    expect((await h.person(id)).status).toBe("enrolled");
  });

  it("holds somebody whose phone is in a name below the programme's threshold", async () => {
    const programme = await h.programme({ template: "emergency" });
    await checks(programme, { min_name_score: 85 });
    h.world.account = { account: "found", name: "Somebody Else" };
    h.scores.set("Somebody Else", 85);
    expect((await h.person((await withNumber(programme)).id)).status).toBe("enrolled");
    h.scores.set("Somebody Else", 84);
    const { id } = await withNumber(programme);
    expect(await h.person(id)).toMatchObject({
      status: "on_hold",
      held_from: "enrolled",
      payout: { name_check: "mismatch", name_score: 84 },
    });
    expect(await reasonsOf(id)).toEqual(["wallet_name_mismatch"]);
    expect(await verify(id)).toMatchObject({ http: 409, code: "wrong_status" });
    await checks(programme, { min_name_score: 80 });
    expect((await h.person((await withNumber(programme)).id)).status).toBe("enrolled");
  });

  it("holds somebody whose number is nobody's, and lets pass a rail that cannot tell", async () => {
    h.world.account = { account: "not_found" };
    expect(await reasonsOf((await withNumber()).id)).toEqual(["no_such_account"]);
    h.world.account = { account: "not_supported" };
    expect(await verify((await withNumber()).id)).toMatchObject({ status: "verified" });
  });

  it("waits for a rail that did not answer, until the agent sends it again", async () => {
    h.world.account = undefined;
    const { id, key, body } = await withNumber();
    expect(await verify(id)).toMatchObject({ http: 409, code: "name_check_missing" });
    expect((await h.register(key, body)).http).toBe(200);
    expect((await h.person(id)).payout?.name_check).toBe("unavailable");
    h.world.account = { account: "found", name: NAME };
    expect((await h.register(key, body)).http).toBe(200);
    expect(await verify(id)).toMatchObject({ status: "verified" });
    // Found to be somebody else's only now: held all the same.
    h.world.account = undefined;
    const late = await withNumber();
    h.world.account = { account: "found", name: "Somebody Else" };
    await h.register(late.key, late.body);
    expect(await reasonsOf(late.id)).toEqual(["wallet_name_mismatch"]);
  });

  it("holds somebody whom the ID register knows otherwise, or not at all", async () => {
    const doubts: [typeof h.world.person, string[]][] = [
      [null, ["id_not_found"]],
      [{ fullName: "Somebody Else", dateOfBirth: "1987-06-05" }, ["id_name_mismatch"]],
      [{ fullName: NAME, dateOfBirth: "1987-06-06" }, ["birth_date_mismatch"]],
      [
        { fullName: "Somebody Else", dateOfBirth: "1990-01-01" },
        ["birth_date_mismatch", "id_name_mismatch"],
      ],
    ];
    for (const [person, reasons] of doubts) {
      const { id } = await withNumber();
      h.world.person = person;
      expect(await verify(id)).toMatchObject({ status: "on_hold", verified_by: null });
      expect(await reasonsOf(id)).toEqual(reasons);
    }
  });

  it("goes on once somebody independent called them and the doubt was let pass", async () => {
    const { id } = await withNumber();
    h.world.person = { fullName: "Somebody Else", dateOfBirth: "1987-06-05" };
    await verify(id);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ code: "back_check_open" });
    await h.callBack(id);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ status: "enrolled" });
    // Another doubt about the same person is a new one.
    h.world.person = { fullName: "Somebody Else", dateOfBirth: "1987-06-06" };
    expect((await verify(id)).status).toBe("on_hold");
    expect(await reasonsOf(id)).toEqual(["birth_date_mismatch"]);
    await h.callBack(id, "confirmed", h.analyst);
    await h.decide(h.verifier, id, "release");
    expect(await verify(id)).toMatchObject({ status: "verified" });
  });

  it("changes nothing for a wrong ID number, or while the register is away", async () => {
    const { id } = await withNumber();
    const before = await h.person(id);
    expect(await verify(id, h.verifier, "990000124")).toMatchObject({
      http: 422,
      code: "id_number_differs",
    });
    h.world.person = undefined;
    expect(await verify(id)).toMatchObject({ http: 503, code: "id_registry_unavailable" });
    expect(await h.person(id)).toEqual(before);
    expect(await verify((await enrolled()).id)).toMatchObject({ code: "no_payout_number" });
  });

  it("happens once when two verifiers do it at the same moment", async () => {
    const { id } = await withNumber();
    const { version } = await h.person(id);
    const both = await Promise.all(
      ["one", "two"].map((who) => verify(id, { role: "verifier", id: who }, ID, version)),
    );
    expect(both.map(({ http }) => http).sort()).toEqual([200, 409]);
  });
});

describe("back-checks", () => {
  it("are a share of those verified that each programme sets", async () => {
    const programme = await h.programme();
    const standard = await h.call(h.manager, "GET", `/programmes/${programme}`);
    expect([standard.back_check_percent, standard.min_name_score]).toEqual([10, 85]);
    const { programme: emergency, id } = await withNumber();
    await verify(id);
    expect(await checks(emergency, { back_check_percent: 40 })).toMatchObject({
      http: 200,
      back_check_percent: 40,
    });
    h.world.inSample = true;
    const sampled = await withNumber(emergency);
    expect((await verify(sampled.id)).status).toBe("verified");
    expect(h.world.percents).toEqual([5, 40]);
    expect(await toCall(emergency, h.analyst)).toMatchObject([
      { beneficiary_id: sampled.id, why: "sample" },
    ]);
    for (const back_check_percent of [0, 101]) {
      expect((await checks(emergency, { back_check_percent })).http).toBe(400);
    }
    expect(await checks(emergency, { version: 1 })).toMatchObject({ code: "version_conflict" });
  });

  it("come before approval, and whoever verified does not approve", async () => {
    h.world.inSample = true;
    const { id } = await withNumber();
    await verify(id);
    await h.pool.query("UPDATE beneficiaries SET status = 'eligible' WHERE id = $1", [id]);
    expect(await h.decide(h.manager, id, "approve")).toMatchObject({ code: "back_check_open" });
    await h.callBack(id);
    const self: Who = { role: "programme_manager", id: h.verifier.role };
    expect(await h.decide(self, id, "approve")).toMatchObject({ code: "separation_of_duties" });
    expect(await h.decide(h.manager, id, "approve")).toMatchObject({ status: "approved" });
  });

  it("are made by somebody who had nothing to do with them, and hidden from the others", async () => {
    h.world.inSample = true;
    const { id, programme } = await withNumber();
    await verify(id);
    for (const who of [h.officer.role, h.verifier.role]) {
      const caller: Who = { role: "verifier", id: who };
      expect(await toCall(programme, caller)).toEqual([]);
      expect(await h.callBack(id, "confirmed", caller)).toMatchObject({
        code: "separation_of_duties",
      });
    }
    expect(await toCall(programme, h.analyst)).toHaveLength(1);
  });

  it("flag whoever says otherwise, and somebody else calls again", async () => {
    h.world.inSample = true;
    const { id, programme } = await withNumber();
    await verify(id);
    expect(await h.callBack(id, "unreachable")).toMatchObject({ status: "open", attempts: 1 });
    expect((await h.person(id)).status).toBe("verified");
    expect(await h.callBack(id, "not_confirmed")).toMatchObject({ status: "not_confirmed" });
    expect(await h.person(id)).toMatchObject({ status: "flagged", held_from: "verified" });
    expect(await reasonsOf(id)).toEqual(["back_check_failed"]);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ code: "back_check_open" });
    expect((await h.callBack(id)).code).toBe("separation_of_duties");
    expect(await h.callBack(id, "confirmed", h.analyst)).toMatchObject({ status: "confirmed" });
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ status: "verified" });
    expect(await toCall(programme, { role: "verifier", id: "new" })).toEqual([]);
  });
});

it("is open to these roles only", async () => {
  const id = uuidV7();
  const expected: [string, string, string[]][] = [
    ["GET", `/programmes/${id}/verifications`, ["verifier"]],
    ["POST", `/beneficiaries/${id}/verify`, ["verifier"]],
    ["GET", `/programmes/${id}/back-checks`, ["verifier", "risk_analyst"]],
    [
      "GET",
      `/beneficiaries/${id}/duplicates`,
      ["verifier", "programme_manager", "risk_analyst", "auditor"],
    ],
    ["POST", `/back-checks/${id}/results`, ["verifier", "risk_analyst"]],
    ["PUT", `/programmes/${id}/checks`, ["programme_manager"]],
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
