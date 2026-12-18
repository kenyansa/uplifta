// Finding people who are here already (§9.2 KYB-5). What is alike is
// vault-svc's to say, and measured there; here is what follows from it.
import { uuidV7 } from "@uplifta/contracts";
import { cellToLatLng, gridRing } from "h3-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MOST_PER_AGENT_AND_DAY, checkWaiting } from "../src/duplicates.ts";
import { ELSEWHERE, HOME, latLngToCell, startHarness, type Harness } from "./harness.ts";

/** The middle of the nth ring of cells around HOME: 1 is next door. */
function away(ring: number): string {
  const [lat = 0, lng = 0] = HOME.split(",").map(Number);
  const [cell = ""] = gridRing(latLngToCell(lat, lng, 9), ring);
  return cellToLatLng(cell)
    .map((degrees) => degrees.toFixed(6))
    .join(",");
}
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(async () => {
  await h.clear();
  h.world.looks = true;
});

let next = 100_000_000;
/** Somebody with an ID number of their own, in an emergency programme. */
async function enroll(fields: object = {}, programme?: string) {
  const at = programme ?? (await h.programme({ template: "emergency" }));
  const id = uuidV7();
  const body = h.enrollment(id, {
    consent: h.consent(),
    national_id: String(next++),
    date_of_birth: `19${String(10 + (next % 80))}-06-05`,
    ...fields,
  });
  const made = await h.call(h.officer, "POST", `/programmes/${at}/enrollments`, body);
  expect(made.http).toBe(201);
  return { id, programme: at, body, status: made.status, code: made.registration_code };
}
const reasonsOf = async (id: string) =>
  (await h.person(id)).review_reasons.map(({ reason }) => reason).sort();
const duplicates = async (id: string, who = h.analyst) =>
  h.call(who, "GET", `/beneficiaries/${id}/duplicates`);
const verify = async (id: string, national_id: string) =>
  h.call(h.verifier, "POST", `/beneficiaries/${id}/verify`, {
    national_id,
    version: (await h.person(id)).version,
  });

describe("an enrollment", () => {
  it("is flagged for an ID number that is here already, also in another programme", async () => {
    const first = await enroll();
    const second = await enroll({ national_id: first.body.national_id, gps: ELSEWHERE });
    expect(first.status).toBe("enrolled");
    expect(second.status).toBe("flagged");
    expect(await reasonsOf(second.id)).toEqual(["same_national_id"]);
    // Whoever was here first is not stopped, but the pair shows from both sides.
    expect((await h.person(first.id)).status).toBe("enrolled");
    for (const [one, other] of [
      [first, second],
      [second, first],
    ] as const) {
      expect((await duplicates(one.id)).duplicates).toMatchObject([
        { beneficiary_id: other.id, why: "same_national_id", score: null, status: other.status },
      ]);
    }
  });

  it.each([
    [90, "flagged", "likely_duplicate"],
    [89, "on_hold", "possible_duplicate"],
    [75, "on_hold", "possible_duplicate"],
  ])("that scores %i is %s, wherever they live", async (score, status, reason) => {
    const first = await enroll({ full_name: "Achieng Odhiambo" });
    h.world.alike.set("Achieng Odhiambo", score);
    const second = await enroll({ full_name: "Odiambo Achien", gps: ELSEWHERE });
    expect(second.status).toBe(status);
    expect(await reasonsOf(second.id)).toEqual([reason]);
    expect((await duplicates(second.id)).duplicates).toMatchObject([
      { beneficiary_id: first.id, why: "similar", score },
    ]);
    // Never decided by a score: a person calls, and then lets them pass.
    expect((await h.person(second.id)).status).not.toBe("rejected");
    expect(await h.decide(h.verifier, second.id, "release")).toMatchObject({
      code: "back_check_open",
    });
    await h.callBack(second.id);
    expect(await h.decide(h.verifier, second.id, "release")).toMatchObject({ status: "enrolled" });
    await checkWaiting(h.stores, h.logger);
    expect((await h.person(second.id)).status).toBe("enrolled");
  });

  it("names those in the same and the neighbouring cells, and nobody else", async () => {
    const programme = await h.programme({ template: "emergency" });
    const here = await enroll({ full_name: "Same Cell" }, programme);
    const beside = await enroll({ full_name: "Next Cell", gps: away(1) }, programme);
    await enroll({ full_name: "Two Cells Off", gps: away(2) }, programme);
    expect(here.status).toBe("enrolled");
    expect(beside.status).toBe("enrolled");
    h.world.near.length = 0;
    await enroll({ full_name: "New Comer" }, programme);
    const named = h.world.near.flat().map((token) => h.values.get(token));
    expect(named.sort()).toEqual(["Next Cell", "Same Cell"]);
  });

  it("needs a person when there are too many to look at", async () => {
    h.world.complete = false;
    expect(await reasonsOf((await enroll()).id)).toEqual(["too_many_alike"]);
  });

  it("finds one of two who are enrolled at the same moment", async () => {
    const programme = await h.programme({ template: "emergency" });
    const both = await Promise.all([
      enroll({ national_id: "777777777" }, programme),
      enroll({ national_id: "777777777" }, programme),
    ]);
    const states = await Promise.all(both.map(async ({ id }) => (await h.person(id)).status));
    expect(states).toContain("flagged");
  });
});

describe("a payout number", () => {
  async function numbered(number: string, programme: string, at = new Date()) {
    const person = await enroll({}, programme);
    const agent_id = `agent-${person.id.slice(-12)}`;
    const body = h.registration(person.code, { number, agent_id });
    expect((await h.register(await h.agent(agent_id), body)).http).toBe(201);
    return { ...person, at };
  }

  it("shared by a few is looked at, and by many is flagged", async () => {
    const programme = await h.programme({ template: "emergency" });
    const people = [];
    for (let n = 0; n < 4; n++) people.push(await numbered("0199000001", programme));
    const states = await Promise.all(people.map(async ({ id }) => (await h.person(id)).status));
    expect(states).toEqual(["enrolled", "on_hold", "on_hold", "flagged"]);
    expect(await reasonsOf(people[1]?.id ?? "")).toEqual(["number_shared"]);
    expect(await reasonsOf(people[3]?.id ?? "")).toEqual(["number_shared_by_many"]);
    expect((await duplicates(people[3]?.id ?? "")).duplicates).toHaveLength(3);
    const own = await numbered("0199000002", programme);
    expect((await h.person(own.id)).status).toBe("enrolled");
  });

  it("from an agent who registers unusually many flags them", async () => {
    const programme = await h.programme({ template: "emergency" });
    const key = await h.agent("agent-busy");
    const register = async (number: string) => {
      const { id, code } = await enroll({}, programme);
      await h.register(key, h.registration(code, { number, agent_id: "agent-busy" }));
      return id;
    };
    await register("0199000001");
    // The day's others, put in directly.
    const add = (many: number, at: string) =>
      h.pool.query(
        `WITH people AS (
           INSERT INTO beneficiaries (id, programme_id, country, status, language, full_name_token)
           SELECT gen_random_uuid(), $1, 'KE', 'censused', 'sw',
                  'tok_full_name_' || replace(gen_random_uuid()::text, '-', '')
             FROM generate_series(1, $2) RETURNING id)
         INSERT INTO payout_instruments (id, beneficiary_id, country, rail, number_token, agent_id,
                                         created_at, sharing_checked_at)
         SELECT gen_random_uuid(), id, 'KE', 'airtel-ke',
                'tok_phone_' || replace(gen_random_uuid()::text, '-', ''), 'agent-busy',
                now() - $3::interval, now() FROM people`,
        [programme, many, at],
      );
    await add(100, "25 hours");
    await add(MOST_PER_AGENT_AND_DAY - 2, "1 hour");
    expect((await h.person(await register("0199000002"))).status).toBe("enrolled");
    const last = await register("0199000003");
    expect((await h.person(last)).status).toBe("flagged");
    expect(await reasonsOf(last)).toEqual(["agent_unusually_busy"]);
  });
});

describe("without vault-svc's answer", () => {
  it("nobody is verified, until it was looked for after all", async () => {
    const first = await enroll();
    h.world.looks = undefined;
    const { id, code, body } = await enroll({ national_id: first.body.national_id });
    expect((await h.person(id)).status).toBe("enrolled");
    expect((await duplicates(id)).looked).toBe(false);
    await h.register(await h.agent(), h.registration(code));
    expect(await verify(id, body.national_id)).toMatchObject({
      http: 409,
      code: "duplicates_not_checked",
    });
    h.world.looks = true;
    await checkWaiting(h.stores, h.logger);
    expect((await duplicates(id)).looked).toBe(true);
    expect((await h.person(id)).status).toBe("flagged");
  });

  it("a new number of somebody approved cannot be released", async () => {
    const { id, code } = await enroll();
    const key = await h.agent();
    await h.register(key, h.registration(code));
    await h.pool.query("UPDATE beneficiaries SET status = 'approved' WHERE id = $1", [id]);
    h.world.looks = undefined;
    await h.register(key, h.registration(code, { number: "0199000002" }));
    expect((await h.person(id)).status).toBe("on_hold");
    await h.callBack(id);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({
      code: "duplicates_not_checked",
    });
    h.world.looks = true;
    await checkWaiting(h.stores, h.logger);
    expect(await h.decide(h.verifier, id, "release")).toMatchObject({ status: "approved" });
  });
});

describe("what risk-svc is told (§9.4)", () => {
  const told = async (type: string) => {
    const { rows } = await h.pool.query<{ payload: Record<string, unknown> }>(
      `SELECT payload->'payload' AS payload FROM outbox WHERE payload->>'type' = $1 ORDER BY seq`,
      [type],
    );
    return rows.map(({ payload }) => payload);
  };

  it("is who enrolled them, when, and whom else at that very point", async () => {
    const programme = await h.programme({ template: "emergency" });
    const first = await enroll({}, programme);
    const beside = await enroll({ gps: away(1) }, programme);
    const second = await enroll({}, programme);
    await checkWaiting(h.stores, h.logger);
    const events = await told("registry.beneficiary_enrolled");
    expect(events.map((each) => [each["beneficiary_id"], each["same_point"]])).toEqual([
      [first.id, []],
      [beside.id, []],
      [second.id, [first.id]],
    ]);
    expect(events[0]).toMatchObject({ officer_id: h.officer.role, outside_area: false });
    expect(JSON.stringify(events)).not.toMatch(/34\.2|tok_/);
  });

  it("is each number's agent, score, SIM swap and others on it", async () => {
    const programme = await h.programme({ template: "emergency" });
    const key = await h.agent();
    const [one, two] = [await enroll({}, programme), await enroll({}, programme)];
    h.world.simSwap = new Date("2026-12-17T08:00:00Z");
    await h.register(key, h.registration(one.code));
    // A carrier that does not answer stops nobody.
    h.world.simSwap = undefined;
    expect((await h.register(key, h.registration(two.code))).http).toBe(201);
    expect(await told("registry.payout_number_registered")).toMatchObject([
      {
        beneficiary_id: one.id,
        agent_id: "agent-ke-1",
        name_score: 100,
        sim_swapped_at: "2026-12-17T08:00:00.000Z",
        shared_with: [],
      },
      { beneficiary_id: two.id, sim_swapped_at: null, shared_with: [one.id] },
    ]);
  });
});

it("keeps and tells no personal data about a pair", async () => {
  const first = await enroll({ full_name: "Achieng Odhiambo" });
  h.world.alike.set("Achieng Odhiambo", 95);
  const second = await enroll({ full_name: "Odiambo Achien" });
  const answer = JSON.stringify(await duplicates(second.id));
  const { rows } = await h.pool.query<{ row: string }>(
    `SELECT t::text AS row FROM duplicate_candidates t UNION ALL SELECT t::text FROM outbox t
      UNION ALL SELECT t::text FROM review_reasons t UNION ALL SELECT t::text FROM beneficiaries t`,
  );
  const all = [answer, ...h.lines, ...rows.map(({ row }) => row)].join("\n");
  expect(all).toContain(first.id);
  expect(all).not.toMatch(/Achien|Odhiambo|Odiambo/);
  expect(all).not.toContain(second.body.national_id);
  // The answer does not even have the tokens.
  expect(answer).not.toContain("tok_");
});
