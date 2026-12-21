// What the Registry module reads: somebody's story, the tokens behind their
// masked fields, and search by an exact ID number (PLAN 3.8, D34, ADR-0011).
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startHarness, type Harness, type Who } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

async function enrolled(fields: object = {}) {
  const id = await h.programme({ template: "emergency" });
  const counted = h.household();
  expect((await h.call(h.officer, "POST", `/programmes/${id}/households`, counted)).http).toBe(201);
  const body = h.enrollment(counted.beneficiary_id, fields);
  expect((await h.call(h.officer, "POST", `/programmes/${id}/enrollments`, body)).http).toBe(201);
  return { programme: id, beneficiary: counted.beneficiary_id };
}
const audited = async (action: string) => {
  const { rows } = await h.pool.query<{ entry: Record<string, unknown> }>(
    "SELECT payload->'payload' AS entry FROM outbox WHERE topic = 'audit.events' ORDER BY seq",
  );
  return rows.map(({ entry }) => entry).filter((entry) => entry["action"] === action);
};
const search = (who: Who, value: string, country = "KE") =>
  h.call(who, "POST", "/beneficiaries/search", { country, kind: "national_id", value });

describe("somebody's history", () => {
  it("says what happened, who did it and why, latest first", async () => {
    const { beneficiary } = await enrolled();
    expect((await h.decide(h.verifier, beneficiary, "hold")).http).toBe(200);
    const { http, history } = (await h.call(
      h.verifier,
      "GET",
      `/beneficiaries/${beneficiary}/history`,
    )) as unknown as {
      http: number;
      history: {
        action: string;
        status: string;
        previous_status: string | null;
        actor: { id: string };
        reason: string | null;
      }[];
    };
    expect(http).toBe(200);
    expect(history.map(({ status, previous_status: was }) => [was, status])).toEqual([
      ["enrolled", "on_hold"],
      ["censused", "enrolled"],
      [null, "censused"],
    ]);
    expect(history[0]).toMatchObject({
      actor: { id: h.verifier.id ?? h.verifier.role },
      reason: "Because the test says so",
    });
    expect(history[2]?.actor.id).toBe(h.officer.id ?? h.officer.role);
  });

  it("is only for staff of its country", async () => {
    const { beneficiary } = await enrolled();
    const elsewhere = { role: "verifier" as const, countries: ["MW"] };
    expect((await h.call(elsewhere, "GET", `/beneficiaries/${beneficiary}/history`)).http).toBe(
      403,
    );
    expect((await h.call(h.manager, "GET", `/beneficiaries/${beneficiary}/history`)).http).toBe(
      200,
    );
  });
});

describe("the tokens behind a person", () => {
  it("are those the vault holds, for those who may reveal something", async () => {
    const { beneficiary } = await enrolled();
    const tokens = (await h.call(
      h.verifier,
      "GET",
      `/beneficiaries/${beneficiary}/tokens`,
    )) as unknown as Record<string, unknown>;
    expect(tokens).toMatchObject({ http: 200, payout_number: null, photos: [] });
    const shapes = {
      full_name: /^tok_full_name_/,
      national_id: /^tok_national_id_/,
      date_of_birth: /^tok_date_of_birth_/,
      enrolled_place: /^tok_gps_/,
      household_place: /^tok_gps_/,
    };
    for (const [field, shape] of Object.entries(shapes)) {
      expect(String(tokens[field]), field).toMatch(shape);
    }
    expect(h.values.get(String(tokens["national_id"]))).toBe("990000123");
    // Programme managers and auditors see states, never what is behind them.
    for (const who of [h.manager, { role: "auditor" as const }]) {
      expect((await h.call(who, "GET", `/beneficiaries/${beneficiary}/tokens`)).http).toBe(403);
    }
  });
});

describe("search", () => {
  it("finds somebody by their exact ID number, and audits it without the number", async () => {
    const { beneficiary } = await enrolled();
    await enrolled({ national_id: "990000999" });
    const found = (await search(h.verifier, "990000123")) as unknown as {
      http: number;
      beneficiaries: { beneficiary_id: string }[];
    };
    expect(found.http).toBe(200);
    expect(found.beneficiaries.map((person) => person.beneficiary_id)).toEqual([beneficiary]);
    expect((await search(h.analyst, "990000124")) as unknown).toMatchObject({ beneficiaries: [] });

    const entries = await audited("beneficiary.searched");
    expect(entries).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toContain("99000012");
    expect(entries[0]).toMatchObject({
      actor: { type: "user", id: "verifier" },
      target: { type: "search" },
    });
  });

  it("is only for those who may read ID numbers, where they work", async () => {
    await enrolled();
    for (const who of [h.officer, h.manager, { role: "auditor" as const }]) {
      expect((await search(who, "990000123")).http).toBe(403);
    }
    const elsewhere = { role: "verifier" as const, countries: ["MW"] };
    expect((await search(elsewhere, "990000123")).http).toBe(403);
    const answer = await h.app.inject({
      method: "POST",
      url: "/beneficiaries/search",
      headers: {
        authorization: `Bearer ${await h.auth.userContext(
          { id: "verifier", roles: ["verifier"], countries: ["KE"], programmes: ["*"] },
          "registry-svc",
        )}`,
      },
      payload: { country: "KE", kind: "national_id", value: "990000123" },
    });
    expect(answer.headers["cache-control"]).toBe("no-store");
  });

  it("leaves out people of programmes the caller does not work in", async () => {
    const { programme } = await enrolled();
    const other = { role: "verifier" as const, programmes: [uuidV7()] };
    const found = (await search(other, "990000123")) as unknown as { beneficiaries: unknown[] };
    expect(found.beneficiaries).toEqual([]);
    const theirs = { role: "verifier" as const, programmes: [programme] };
    expect(
      ((await search(theirs, "990000123")) as unknown as { beneficiaries: unknown[] })
        .beneficiaries,
    ).toHaveLength(1);
  });
});
