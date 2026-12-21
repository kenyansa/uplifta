// Eligibility rules (§9.2 KYB-6).
import { STAFF_ROLES } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEMPLATE_RULES, evaluate, type Facts, type Rule } from "../src/eligibility.ts";
import { HOME, latLngToCell, startHarness, type Harness } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

const LARGE: Rule = {
  id: "large_household",
  description: "Five or more live there",
  fact: "household_members",
  at_least: 5,
};
async function programme(fields: object = {}): Promise<string> {
  const id = await h.programme(fields);
  const [lat = 0, lng = 0] = HOME.split(",").map(Number);
  const area = { area_id: uuidV7(), name: "Siaya", cells: [latLngToCell(lat, lng, 7)] };
  expect((await h.call(h.manager, "POST", `/programmes/${id}/areas`, area)).http).toBe(201);
  return id;
}
/** Somebody verified: counted, or with the doubt about it settled by a person. */
async function verified(at: string, { counted = true, members = 5 } = {}): Promise<string> {
  const house = h.household({ members });
  const id = house.beneficiary_id;
  if (counted) await h.call(h.officer, "POST", `/programmes/${at}/households`, house);
  const body = h.enrollment(id, counted ? {} : { consent: h.consent() });
  await h.call(h.officer, "POST", `/programmes/${at}/enrollments`, body);
  if (!counted) {
    await h.callBack(id);
    expect(await h.decide(h.analyst, id, "release")).toMatchObject({ status: "enrolled" });
  }
  // How somebody is verified is in verification.test.ts.
  await h.pool.query("UPDATE beneficiaries SET status = 'verified' WHERE id = $1", [id]);
  return id;
}
const decide = async (at: string, fields: object = {}) =>
  h.call(h.manager, "POST", `/programmes/${at}/eligibility`, fields);
const change = async (at: string, version: number, rules: unknown[]) =>
  h.call(h.manager, "POST", `/programmes/${at}/rule-sets`, {
    version,
    rules,
    reason: "Agreed with the county",
  });
const why = async (id: string) =>
  (await h.call(h.verifier, "GET", `/beneficiaries/${id}/eligibility`)).decisions;
const statusOf = async (id: string) => (await h.person(id)).status;

describe("rules", () => {
  const facts: Facts = {
    in_census: true,
    counted_before_announcement: true,
    in_target_area: true,
    household_members: 5,
  };
  const outcomes = (rules: readonly Rule[], found: Partial<Facts>, settled: string[] = []) =>
    evaluate(rules, { ...facts, ...found }, new Set(settled)).results.map((r) => r.outcome);

  it("all have to hold", () => {
    const { standard, emergency } = TEMPLATE_RULES;
    expect(evaluate(standard, facts, new Set()).eligible).toBe(true);
    const outside = { ...facts, in_target_area: false };
    expect(evaluate(standard, outside, new Set()).eligible).toBe(false);
    expect(outcomes(standard, { in_target_area: false })).toEqual(["passed", "passed", "failed"]);
    expect(outcomes(emergency, { in_census: false })).toEqual(["passed"]);
  });

  it("compare numbers at their edges, and what is not known does not hold", () => {
    const between: Rule = { ...LARGE, at_most: 7 };
    const found = [4, 5, 7, 8, null].map((n) => outcomes([between], { household_members: n })[0]);
    expect(found).toEqual(["failed", "passed", "passed", "failed", "failed"]);
  });

  it("are accepted only for the very doubt that a person settled", () => {
    const { standard } = TEMPLATE_RULES;
    const uncounted = { in_census: false, counted_before_announcement: false };
    expect(outcomes(standard, uncounted)).toEqual(["failed", "failed", "passed"]);
    expect(outcomes(standard, uncounted, ["not_in_census"])).toEqual([
      "accepted",
      "accepted",
      "passed",
    ]);
    expect(outcomes(standard, uncounted, ["outside_target_area"])).toContain("failed");
    const opposite: Rule = { id: "not_counted", description: "New", fact: "in_census", is: false };
    expect(outcomes([opposite], {}, ["not_in_census"])).toEqual(["failed"]);
  });
});

describe("deciding", () => {
  it("makes those eligible who fit, and says why, with the version", async () => {
    const at = await programme();
    const fits = await verified(at);
    await h.call(h.manager, "POST", `/programmes/${at}/announce`, { version: 1 });
    const late = await verified(at);
    // Late ones are flagged when they enroll; here only the rules are looked at.
    expect(await decide(at)).toMatchObject({ http: 200, eligible: 1, not_eligible: 1, next: null });
    expect([await statusOf(fits), await statusOf(late)]).toEqual(["eligible", "verified"]);
    expect(await why(late)).toMatchObject([
      {
        rule_set_version: 1,
        eligible: false,
        decided_by: h.manager.role,
        rules: [
          { rule: "in_census", outcome: "passed", found: true },
          {
            rule: "counted_in_time",
            description: "Counted before the programme was announced",
            outcome: "failed",
            found: false,
          },
          { rule: "in_target_area", outcome: "passed", found: true },
        ],
      },
    ]);
    await h.callBack(late);
    expect(await h.decide(h.manager, late, "approve")).toMatchObject({ code: "wrong_status" });
    expect(await h.decide(h.manager, fits, "approve")).toMatchObject({ status: "approved" });
    const { rows } = await h.pool.query<{ actions: string[] }>(
      `SELECT array_agg(payload->'payload'->>'action') AS actions FROM outbox`,
    );
    expect(rows[0]?.actions).toEqual(
      expect.arrayContaining(["beneficiary.eligible", "beneficiary.not_eligible"]),
    );
  });

  it("lets in whom nobody counted, if a person let that pass", async () => {
    const at = await programme();
    const id = await verified(at, { counted: false });
    expect(await decide(at)).toMatchObject({ eligible: 1 });
    const [decision] = await why(id);
    expect(decision?.rules.map(({ outcome }) => outcome)).toEqual([
      "accepted",
      "accepted",
      "passed",
    ]);
  });

  it("goes page by page, and leaves others alone", async () => {
    const at = await programme();
    const ids = [await verified(at), await verified(at), await verified(at)];
    const elsewhere = await verified(await programme());
    const first = await decide(at, { limit: 2 });
    expect(first).toMatchObject({ eligible: 2 });
    expect(await decide(at, { limit: 2, after: first.next })).toMatchObject({
      eligible: 1,
      next: null,
    });
    expect(await Promise.all(ids.map(statusOf))).toEqual(["eligible", "eligible", "eligible"]);
    expect(await statusOf(elsewhere)).toBe("verified");
  });

  it("by two at one moment decides once", async () => {
    const at = await programme();
    const ids = [await verified(at), await verified(at)];
    const both = await Promise.all([decide(at), decide(at)]);
    expect(both.map(({ http }) => http)).toEqual([200, 200]);
    expect(both.reduce((sum, { eligible }) => sum + eligible, 0)).toBe(2);
    for (const id of ids) expect(await why(id)).toHaveLength(1);
  });

  it("takes nobody into a standard programme before its area is drawn", async () => {
    const at = await h.programme();
    const id = await verified(at);
    expect(await decide(at)).toMatchObject({ eligible: 0, not_eligible: 1 });
    expect((await why(id))[0]?.rules.at(-1)).toMatchObject({
      rule: "in_target_area",
      outcome: "failed",
    });
  });

  it("does not stop for somebody whose place is not known: they are not in the area", async () => {
    const at = await programme();
    const [lost, found] = [await verified(at), await verified(at)];
    // As with people brought over from elsewhere, who were never enrolled on a phone.
    await h.pool.query("UPDATE beneficiaries SET enrolled_cell = NULL WHERE id = $1", [lost]);
    expect(await decide(at)).toMatchObject({ http: 200, eligible: 1, not_eligible: 1 });
    expect(await statusOf(found)).toBe("eligible");
    expect((await why(lost))[0]?.rules.at(-1)).toMatchObject({
      rule: "in_target_area",
      outcome: "failed",
    });
  });

  it("in an emergency takes everybody in the area, or everybody if none is drawn", async () => {
    for (const at of [
      await h.programme({ template: "emergency" }),
      await programme({ template: "emergency" }),
    ]) {
      await verified(at);
      expect(await decide(at)).toMatchObject({ eligible: 1, not_eligible: 0 });
    }
  });
});

describe("changing the rules", () => {
  it("makes a new version, and leaves what was decided as it was", async () => {
    const at = await programme();
    const before = await verified(at, { members: 2 });
    await decide(at);
    const then = await why(before);
    const small = await verified(at, { members: 2 });
    const rules = [...TEMPLATE_RULES.standard, LARGE];
    expect(await change(at, 1, rules)).toMatchObject({ http: 201, version: 2 });

    expect(await decide(at)).toMatchObject({ eligible: 0, not_eligible: 1 });
    expect(await why(before)).toEqual(then);
    expect(await statusOf(before)).toBe("eligible");
    const sets = await h.call(h.verifier, "GET", `/programmes/${at}/rule-sets`);
    expect(sets.rule_sets.map(({ version, rules: each }) => [version, each.length])).toEqual([
      [2, 4],
      [1, 3],
    ]);
    expect((await why(small))[0]).toMatchObject({ rule_set_version: 2, eligible: false });

    // Asked again, nothing is new; with other rules, it is.
    await decide(at);
    expect(await why(small)).toHaveLength(1);
    await change(at, 2, [{ ...LARGE, at_least: 2 }]);
    expect(await decide(at)).toMatchObject({ eligible: 1 });
    expect((await why(small)).map((d) => [d.rule_set_version, d.eligible])).toEqual([
      [3, true],
      [2, false],
    ]);
  });

  it("is refused to whoever did not see the last version, also at one moment", async () => {
    const at = await programme();
    const both = await Promise.all([change(at, 1, [LARGE]), change(at, 1, [LARGE])]);
    expect(both.map(({ http }) => http).sort()).toEqual([201, 409]);
    expect(await change(at, 1, [LARGE])).toMatchObject({ http: 409, code: "version_conflict" });
    expect(await change(at, 3, [LARGE])).toMatchObject({ http: 409, code: "version_conflict" });
  });

  it("takes only rules that can be evaluated", async () => {
    const at = await programme();
    const wrong: unknown[][] = [
      [],
      [LARGE, LARGE],
      [{ ...LARGE, at_least: undefined }],
      [{ ...LARGE, at_least: 6, at_most: 5 }],
      [{ ...LARGE, fact: "religion" }],
      [{ ...LARGE, is: true }],
      [{ ...LARGE, fact: "in_census" }],
    ];
    for (const rules of wrong) {
      expect((await change(at, 1, rules)).http, JSON.stringify(rules)).toBe(400);
    }
  });

  it("cannot be done to an old version, not even in the database", async () => {
    const at = await programme();
    await verified(at);
    await decide(at);
    for (const table of ["eligibility_rule_sets", "eligibility_decisions"]) {
      for (const change of [`DELETE FROM ${table}`, `UPDATE ${table} SET programme_id = NULL`]) {
        await expect(h.pool.query(change)).rejects.toThrow("append-only");
      }
    }
  });
});

it("is open to these roles only", async () => {
  const id = uuidV7();
  const staff = ["field_officer", "verifier", "programme_manager", "risk_analyst", "auditor"];
  const expected: ["GET" | "POST", string, string[]][] = [
    ["GET", `/programmes/${id}/rule-sets`, staff],
    ["POST", `/programmes/${id}/rule-sets`, ["programme_manager"]],
    ["POST", `/programmes/${id}/eligibility`, ["programme_manager"]],
    ["GET", `/beneficiaries/${id}/eligibility`, staff],
  ];
  for (const [method, url, users] of expected) {
    const found = await whoMayCall(h.auth, "registry-svc", async (headers) => {
      const request = { method, url, headers };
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
