// Fraud signals, cases and the fraud-loss rate (spec §9.4).
import { randomUUID } from "node:crypto";
import type { Role } from "@uplifta/auth";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import {
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  PhotoCheckedV1,
  PayoutNumberRegisteredV1,
  PayoutTransferChangedV3,
  createEvent,
  uuidV7,
  type EventOf,
} from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { noteSignal } from "../src/cases.ts";
import { migrationSets } from "../src/server.ts";
import {
  LIMITS,
  atOddHour,
  officerSignals,
  payeeSignals,
  scoreOf,
  type EnrolledPerson,
} from "../src/signals.ts";

let auth: TestAuth;
let pool: Pool;
let app: App;
beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "risk_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "risk-cases-test", max: 20 });
  app = buildApp({
    version: "test",
    logger: createLogger({ service: "risk-svc", destination: { write: () => true } }),
    pool,
    authenticate: auth.authenticatorOf("risk-svc"),
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(() =>
  pool.query(
    `TRUNCATE fraud_case_people, fraud_case_signals, fraud_cases, risk_thresholds, payments,
       payout_numbers, enrollments, photos, payout_holds, payout_screenings, outbox`,
  ),
);

const HOUR = 3_600_000;
/** Ten in the morning in Kenya, yesterday. */
const morning = () => {
  const at = new Date(Date.now() - 24 * HOUR);
  at.setUTCHours(7, 0, 0, 0);
  return at;
};
const envelope = { producer: "registry-svc" as const, trace_id: "a".repeat(32) };
type Told = EventOf<
  | typeof BeneficiaryEnrolledV1
  | typeof BeneficiaryEnrolledV2
  | typeof PhotoCheckedV1
  | typeof PayoutNumberRegisteredV1
  | typeof PayoutTransferChangedV3
>;
const tell = (event: Told) => withTransaction(pool, (client) => noteSignal(client, event));

interface Enrolled {
  programme: string;
  officer?: string;
  at?: Date;
  samePoint?: string[];
  outside?: boolean;
  country?: "KE" | "MW";
  /** When the phone says it was done. */
  recorded?: Date;
}
async function enrolled(of: Enrolled): Promise<string> {
  const id = uuidV7();
  await tell(
    createEvent(BeneficiaryEnrolledV2, {
      ...envelope,
      aggregate_id: id,
      aggregate_version: 1,
      payload: {
        beneficiary_id: id,
        programme_id: of.programme,
        country: of.country ?? "KE",
        officer_id: of.officer ?? "officer-1",
        enrolled_at: (of.at ?? morning()).toISOString(),
        recorded_at: of.recorded?.toISOString() ?? null,
        outside_area: of.outside ?? false,
        same_point: of.samePoint ?? [],
      },
    }),
  );
  return id;
}
/** The registry found the same photo of these. */
async function photographed(id: string, programme: string, same: string[]): Promise<void> {
  await tell(
    createEvent(PhotoCheckedV1, {
      ...envelope,
      aggregate_id: id,
      aggregate_version: 1,
      payload: {
        beneficiary_id: id,
        programme_id: programme,
        country: "KE",
        officer_id: "officer-1",
        checked_at: new Date().toISOString(),
        same_photo: same,
      },
    }),
  );
}
async function numbered(
  id: string,
  programme: string,
  fields: { agent?: string; score?: number | null; swapped?: Date; shared?: string[] } = {},
): Promise<void> {
  await tell(
    createEvent(PayoutNumberRegisteredV1, {
      ...envelope,
      aggregate_id: id,
      aggregate_version: 2,
      payload: {
        instrument_id: uuidV7(),
        beneficiary_id: id,
        programme_id: programme,
        country: "KE",
        agent_id: fields.agent ?? `agent-${id.slice(-6)}`,
        registered_at: new Date().toISOString(),
        name_score: fields.score === undefined ? 100 : fields.score,
        sim_swapped_at: fields.swapped?.toISOString() ?? null,
        shared_with: fields.shared ?? [],
      },
    }),
  );
}
async function paid(
  id: string,
  programme: string,
  minor: bigint,
  status: "booked" | "confirmed" = "booked",
): Promise<void> {
  const transfer = uuidV7();
  const event = createEvent(PayoutTransferChangedV3, {
    producer: "payout-svc",
    trace_id: "a".repeat(32),
    aggregate_id: transfer,
    aggregate_version: 8,
    payload: {
      transfer_id: transfer,
      batch_id: uuidV7(),
      programme_id: programme,
      cycle_id: uuidV7(),
      beneficiary_id: id,
      country: "KE",
      rail: "airtel-ke",
      amount: money(minor, "KES"),
      status,
      reason: null,
      attempts: [
        {
          attempt_id: uuidV7(),
          number: 1,
          reference: randomUUID(),
          status: "confirmed",
          rail_id: "AT1",
        },
      ],
    },
  });
  await tell(event);
  await tell(event);
}

interface Case {
  case_id: string;
  subject: { type: string; id: string };
  status: string;
  fraud: boolean | null;
  score: number;
  signals: { signal: string; people: number }[];
  people: { beneficiary_id: string; fraud: boolean }[];
  version: number;
}
interface Answer extends Partial<Case> {
  code?: string;
  cases: Case[];
  programmes: { programme_id: string; rate: number; paid: object; lost: object }[];
  case_from: number;
}
async function call(
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: object,
  who: { role?: Role; countries?: string[]; programmes?: string[] } = {},
) {
  const token = await auth.userContext(
    {
      id: "analyst-1",
      roles: [who.role ?? "risk_analyst"],
      countries: who.countries ?? ["KE"],
      programmes: who.programmes ?? ["*"],
    },
    "risk-svc",
  );
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  return { http: response.statusCode, ...response.json<Answer>() };
}
const cases = async () => (await call("GET", "/cases")).cases;
const decide = async (id: string, decision: string, beneficiary_ids: string[] = []) =>
  call("POST", `/cases/${id}/decisions`, {
    decision,
    version: (await call("GET", `/cases/${id}`)).version,
    reason: "Visited the village",
    beneficiary_ids,
  });
async function screen(programme: string, ids: string[]): Promise<Record<string, string[]>> {
  const payees = ids.map((id) => ({
    transfer_id: uuidV7(),
    beneficiary_id: id,
    number_changed_at: null,
  }));
  const response = await app.inject({
    method: "POST",
    url: "/payout-screenings",
    headers: { authorization: `Bearer ${await auth.serviceToken("payout-svc", "risk-svc")}` },
    payload: {
      screening_id: uuidV7(),
      batch_id: uuidV7(),
      programme_id: programme,
      amount: { amount_minor: "300000", currency: "KES" },
      payees,
    },
  });
  expect(response.statusCode).toBe(200);
  const { held } = response.json<{ held: { transfer_id: string; rules: string[] }[] }>();
  return Object.fromEntries(
    held.map(({ transfer_id, rules }) => [
      payees.find((payee) => payee.transfer_id === transfer_id)?.beneficiary_id ?? "",
      rules,
    ]),
  );
}

/** One officer, one point, one agent: people who are nobody's neighbours (PLAN 3.5). */
async function insider(programme: string, officer = "insider"): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < 6; n++) {
    const id = await enrolled({ programme, officer, samePoint: [...ids] });
    ids.push(id);
    await numbered(id, programme, { agent: "agent-friend" });
  }
  return ids;
}
/** An officer who goes from house to house. */
async function honest(programme: string, many = 20): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < many; n++) {
    const at = new Date(morning().getTime() + n * 600_000);
    const id = await enrolled({ programme, officer: "honest", at });
    await numbered(id, programme, { agent: `agent-${String(n % 3)}` });
    ids.push(id);
  }
  return ids;
}

describe("the signals of an officer", () => {
  const person = (n: number, fields: Partial<EnrolledPerson> = {}): EnrolledPerson => ({
    id: `p${String(n)}`,
    country: "KE",
    enrolledAt: new Date(Date.UTC(2026, 11, 1 + n, 7)),
    recordedAt: null,
    samePoint: [],
    samePhoto: [],
    agentId: `a${String(n)}`,
    sharedWith: [],
    ...fields,
  });
  const many = (count: number, of: (n: number) => Partial<EnrolledPerson>) =>
    officerSignals(Array.from({ length: count }, (_, n) => person(n, of(n)))).map((s) => s.name);

  it("start at their limits, and not before", () => {
    const within = (n: number) => ({
      enrolledAt: new Date(Date.UTC(2026, 11, 1, 5) + n * 60_000),
    });
    expect(many(LIMITS.enrollmentsInDay, within)).toEqual([]);
    expect(many(LIMITS.enrollmentsInDay + 1, within)).toEqual(["many_enrollments"]);
    // As many, but over several days.
    expect(
      many(LIMITS.enrollmentsInDay + 1, (n) => ({
        enrolledAt: new Date(Date.UTC(2026, 11, 1 + Math.floor(n / 20), 5) + (n % 20) * 60_000),
      })),
    ).toEqual([]);
    const late = (count: number) => (n: number) =>
      n < count ? { enrolledAt: new Date(Date.UTC(2026, 11, 1 + n, 20)) } : {};
    expect(many(4, late(LIMITS.oddHours - 1))).toEqual([]);
    expect(many(4, late(LIMITS.oddHours))).toEqual(["odd_hours"]);
    const sharing = (count: number) => (n: number) => (n < count ? { sharedWith: ["x"] } : {});
    expect(many(4, sharing(LIMITS.sharedNumbers - 1))).toEqual([]);
    expect(many(4, sharing(LIMITS.sharedNumbers))).toEqual(["shared_numbers"]);
    expect(many(LIMITS.withOneAgent - 1, () => ({ agentId: "a" }))).toEqual([]);
    expect(many(LIMITS.withOneAgent, () => ({ agentId: "a" }))).toEqual(["one_agent"]);
    expect(many(10, (n) => ({ agentId: n < 8 ? "a" : "b" }))).toEqual([]);
    expect(many(4, (n) => (n === 1 ? { samePoint: ["p0"] } : {}))).toEqual([]);
    expect(many(4, (n) => (n === 2 ? { samePoint: ["p0", "p1"] } : {}))).toEqual(["same_point"]);
    expect(many(4, (n) => (n === 3 ? { samePhoto: ["p0"] } : {}))).toEqual(["same_photo"]);
  });

  it("go by when the phone says it was done, not when it reached us", () => {
    // Sent in the morning, done the night before; and the other way round.
    const night = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 19));
    const day = (n: number) => new Date(Date.UTC(2026, 11, 2 + n, 7));
    expect(many(3, (n) => ({ enrolledAt: day(n), recordedAt: night(n) }))).toEqual(["odd_hours"]);
    expect(many(3, (n) => ({ enrolledAt: night(n), recordedAt: day(n) }))).toEqual([]);
  });

  it("know the time there", () => {
    const at = (hour: number) => new Date(Date.UTC(2026, 11, 1, hour));
    expect([17, 18, 1, 2].map((hour) => atOddHour(at(hour), "KE"))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect([18, 19, 2, 3].map((hour) => atOddHour(at(hour), "MW"))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });
});

it("adds up what is known of a payee, and forgets an old SIM swap", () => {
  const now = new Date("2026-12-18T12:00:00Z");
  const of = (facts: object) =>
    scoreOf(
      payeeSignals(
        "p",
        { outsideArea: false, nameScore: null, simSwappedAt: null, sharesNumber: false, ...facts },
        now,
      ),
    );
  expect(of({})).toBe(0);
  expect(of({ nameScore: 85 })).toBe(0);
  expect(of({ nameScore: 84 })).toBe(30);
  expect(of({ nameScore: 84, outsideArea: true })).toBe(50);
  expect(of({ simSwappedAt: new Date("2026-12-11T12:00:01Z") })).toBe(60);
  expect(of({ simSwappedAt: new Date("2026-12-11T12:00:00Z") })).toBe(0);
  const all = { simSwappedAt: now, nameScore: 1, outsideArea: true, sharesNumber: true };
  expect(of(all)).toBe(100);
});

/** What Insights was told about fraud cases, in order. */
async function caseEvents() {
  const { rows } = await pool.query<{
    status: string;
    fraud: boolean | null;
    version: number;
    ids: string[];
  }>(
    `SELECT payload->'payload'->>'status' AS status, (payload->'payload'->>'fraud')::boolean AS fraud,
            (payload->>'aggregate_version')::int AS version,
            ARRAY(SELECT jsonb_array_elements_text(payload->'payload'->'fraud_beneficiary_ids')
                   ORDER BY 1) AS ids
       FROM outbox WHERE event_type = 'risk.case_changed' ORDER BY seq`,
  );
  return rows;
}

describe("a fraud case", () => {
  it("is opened by the planted insider, and by no honest officer (PLAN 3.5)", async () => {
    const programme = uuidV7();
    const theirs = await honest(programme);
    const planted = await insider(programme);
    const [found, ...others] = await cases();
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      subject: { type: "officer", id: "insider" },
      status: "open",
      fraud: null,
      score: 90,
      signals: [
        { signal: "same_point", people: 6 },
        { signal: "one_agent", people: 0 },
      ],
    });
    expect(found?.people.map((p) => p.beneficiary_id)).toEqual([...planted].sort());
    // Those it points to are not paid; nobody else has to wait.
    const held = await screen(programme, [...planted, ...theirs]);
    expect(Object.keys(held).sort()).toEqual([...planted].sort());
    expect(held[planted[0] ?? ""]).toEqual(["fraud_case"]);
  });

  it("is opened for one photo used for two families, naming both", async () => {
    const programme = uuidV7();
    const first = await enrolled({ programme, officer: "photographer" });
    await honest(programme, 3);
    const second = await enrolled({ programme, officer: "photographer" });
    await photographed(second, programme, [first]);
    const [found, ...others] = await cases();
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      subject: { type: "officer", id: "photographer" },
      signals: [{ signal: "same_photo", people: 2 }],
    });
    expect(found?.people.map((p) => p.beneficiary_id).sort()).toEqual([first, second].sort());
  });

  it("is opened for enrollments done at night that arrived by day", async () => {
    const programme = uuidV7();
    const night = new Date(morning().getTime() - 11 * HOUR);
    for (let n = 0; n < LIMITS.oddHours; n++) {
      await enrolled({ programme, officer: "night", recorded: night, samePoint: [] });
    }
    expect((await cases()).map((c) => c.signals.map((each) => each.signal))).toEqual([]);
    // Only together with something else: odd hours alone are 30, under the threshold.
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) {
      ids.push(
        await enrolled({ programme, officer: "night", recorded: night, samePoint: [...ids] }),
      );
    }
    const [found] = await cases();
    expect(found?.signals.map((each) => each.signal).sort()).toEqual(["odd_hours", "same_point"]);
  });

  it("still takes in enrollments told the first way", async () => {
    const programme = uuidV7();
    const id = uuidV7();
    await tell(
      createEvent(BeneficiaryEnrolledV1, {
        ...envelope,
        aggregate_id: id,
        aggregate_version: 1,
        payload: {
          beneficiary_id: id,
          programme_id: programme,
          country: "KE",
          officer_id: "officer-1",
          enrolled_at: morning().toISOString(),
          outside_area: false,
          same_point: [],
        },
      }),
    );
    const { rows } = await pool.query(
      "SELECT recorded_at FROM enrollments WHERE beneficiary_id = $1",
      [id],
    );
    expect(rows).toEqual([{ recorded_at: null }]);
  });

  it("does not stop the pay of the officer's other people", async () => {
    const programme = uuidV7();
    const other = await enrolled({ programme, officer: "insider" });
    const planted = await insider(programme);
    expect(await screen(programme, [other, ...planted])).not.toHaveProperty(other);
  });

  it("confirmed as fraud counts as lost, and is never paid again (PLAN 3.5)", async () => {
    const programme = uuidV7();
    const theirs = await honest(programme, 4);
    for (const id of theirs) await paid(id, programme, 1_000_000n);
    const planted = await insider(programme);
    const [first = "", second = "", ...innocent] = planted;
    await paid(first, programme, 10_000n);
    await paid(second, programme, 10_000n);
    await paid(second, programme, 999n, "confirmed");
    const loss = async () => (await call("GET", "/fraud-loss")).programmes;
    expect(await loss()).toMatchObject([
      { paid: { amount_minor: "4020000" }, lost: { amount_minor: "0" }, rate: 0 },
    ]);

    const id = (await cases())[0]?.case_id ?? "";
    expect((await decide(id, "confirm", [first])).code).toBe("wrong_status");
    expect(await decide(id, "investigate")).toMatchObject({ status: "investigating", fraud: null });
    expect((await decide(id, "confirm")).code).toBe("people_required");
    expect((await decide(id, "confirm", [uuidV7()])).code).toBe("not_in_programme");
    const elsewhere = await enrolled({ programme: uuidV7() });
    expect((await decide(id, "confirm", [first, elsewhere])).code).toBe("not_in_programme");
    expect(await loss()).toMatchObject([{ rate: 0 }]);
    expect(await decide(id, "confirm", [first, second])).toMatchObject({
      status: "confirmed",
      fraud: true,
    });
    expect(await loss()).toMatchObject([
      {
        programme_id: programme,
        paid: { amount_minor: "4020000", currency: "KES" },
        lost: { amount_minor: "20000", currency: "KES" },
        rate: 0.004975,
      },
    ]);
    const metrics = await app.inject({ method: "GET", url: "/metrics" });
    const line = metrics.body.split("\n").find((each) => each.startsWith("risk_fraud_loss_ratio{"));
    expect(line).toContain(programme);
    expect(line).toMatch(/ 0\.004975$/);

    expect(await decide(id, "close")).toMatchObject({ status: "closed", fraud: true });
    // Closed: those who were not fraud can be paid, the others never.
    expect(Object.keys(await screen(programme, [first, second, ...innocent])).sort()).toEqual(
      [first, second].sort(),
    );
    expect((await decide(id, "investigate")).code).toBe("wrong_status");
    const { rows } = await pool.query<{ actions: string[] }>(
      `SELECT array_agg(payload->'payload'->>'action' ORDER BY seq) AS actions FROM outbox
        WHERE payload->'payload'->'target'->>'type' = 'fraud_case'`,
    );
    expect(rows[0]?.actions).toEqual([
      "fraud_case.opened",
      "fraud_case.investigate",
      "fraud_case.confirm",
      "fraud_case.close",
    ]);
    // Insights hears of each step (D45), and of who was fraud by id alone.
    expect(await caseEvents()).toEqual([
      { status: "open", fraud: null, version: 1, ids: [] },
      { status: "investigating", fraud: null, version: 2, ids: [] },
      { status: "confirmed", fraud: true, version: 3, ids: [first, second].sort() },
      { status: "closed", fraud: true, version: 4, ids: [first, second].sort() },
    ]);
  });

  it("that was a false alarm does not come back for the same people", async () => {
    const programme = uuidV7();
    const planted = await insider(programme);
    const id = (await cases())[0]?.case_id ?? "";
    await decide(id, "investigate");
    expect(await decide(id, "clear")).toMatchObject({ status: "closed", fraud: false });
    expect(await screen(programme, planted)).toEqual({});
    const one = await enrolled({ programme, officer: "insider", at: new Date() });
    await numbered(one, programme, { agent: "agent-friend" });
    expect(await cases()).toHaveLength(1);
    expect((await caseEvents()).at(-1)).toEqual({
      status: "closed",
      fraud: false,
      version: 3,
      ids: [],
    });
  });

  it("takes in more of the same, instead of opening another, also all at once", async () => {
    const programme = uuidV7();
    const planted = await insider(programme);
    await Promise.all(
      [1, 2, 3].map(() => enrolled({ programme, officer: "insider", samePoint: planted })),
    );
    const found = await cases();
    expect(found).toHaveLength(1);
    expect(found[0]?.people).toHaveLength(9);
    expect(found[0]?.signals[0]).toMatchObject({ signal: "same_point", people: 9 });
  });

  it("is also opened for a payee with too many signals, and cleared for good", async () => {
    const programme = uuidV7();
    const id = await enrolled({ programme, outside: true });
    await numbered(id, programme, { score: 80 });
    const fine = await enrolled({ programme, outside: true });
    await numbered(fine, programme);
    expect(await screen(programme, [id, fine])).toEqual({
      [id]: ["low_name_score", "outside_area"],
    });
    const [found] = await cases();
    expect(found).toMatchObject({ subject: { type: "beneficiary", id }, score: 50 });
    await decide(found?.case_id ?? "", "investigate");
    await decide(found?.case_id ?? "", "clear");
    expect(await screen(programme, [id])).toEqual({});
    // What comes later counts anew.
    await numbered(id, programme, { swapped: new Date() });
    expect(await screen(programme, [id])).toEqual({ [id]: ["sim_swapped"] });
  });
});

describe("thresholds", () => {
  it("are each programme's own", async () => {
    const [strict, usual] = [uuidV7(), uuidV7()];
    await enrolled({ programme: strict });
    const path = `/programmes/${strict}/thresholds`;
    expect(await call("GET", path)).toMatchObject({ case_from: 60, hold_from: 50, version: 0 });
    const change = (version: number, fields: object = {}) =>
      call("PUT", path, {
        case_from: 30,
        hold_from: 20,
        version,
        reason: "A risky area",
        ...fields,
      });
    const both = await Promise.all([change(0), change(0)]);
    expect(both.map(({ http }) => http).sort()).toEqual([200, 409]);
    expect((await change(7)).http).toBe(409);
    expect((await change(1, { case_from: 0 })).http).toBe(400);
    for (const programme of [strict, usual]) {
      const ids = [];
      for (let n = 0; n < LIMITS.withOneAgent; n++) {
        const id = await enrolled({ programme, outside: n === 0 });
        await numbered(id, programme, { agent: "agent-village" });
        ids.push(id);
      }
      expect(Object.keys(await screen(programme, ids))).toHaveLength(programme === strict ? 1 : 0);
    }
    const found = await cases();
    expect(found.map(({ subject }) => subject.type).sort()).toEqual(["beneficiary", "officer"]);
  });

  it("are unknown for a programme nobody was enrolled in", async () => {
    expect((await call("GET", `/programmes/${uuidV7()}/thresholds`)).http).toBe(404);
  });
});

it("shows people only what is in their countries and programmes", async () => {
  const programme = uuidV7();
  const [first = ""] = await insider(programme);
  await paid(first, programme, 100n);
  const id = (await cases())[0]?.case_id ?? "";
  for (const who of [{ countries: ["MW"] }, { programmes: [uuidV7()] }]) {
    expect((await call("GET", "/cases", undefined, who)).cases).toEqual([]);
    expect((await call("GET", `/cases/${id}`, undefined, who)).code).toBe("out_of_scope");
    expect((await call("GET", "/fraud-loss", undefined, who)).programmes).toEqual([]);
    const decision = { decision: "investigate", version: 1, reason: "Not mine" };
    expect((await call("POST", `/cases/${id}/decisions`, decision, who)).code).toBe("out_of_scope");
  }
});

it("is open to these roles only", async () => {
  const id = uuidV7();
  const expected: ["GET" | "POST" | "PUT", string, string[]][] = [
    ["GET", "/cases", ["risk_analyst", "auditor"]],
    ["GET", `/cases/${id}`, ["risk_analyst", "auditor"]],
    ["POST", `/cases/${id}/decisions`, ["risk_analyst"]],
    ["GET", `/programmes/${id}/thresholds`, ["risk_analyst", "auditor"]],
    ["PUT", `/programmes/${id}/thresholds`, ["risk_analyst"]],
    ["GET", "/fraud-loss", ["risk_analyst", "auditor", "programme_manager", "finance_approver"]],
  ];
  for (const [method, url, users] of expected) {
    const found = await whoMayCall(auth, "risk-svc", async (headers) => {
      const request = { method, url, headers };
      return (await app.inject(method === "GET" ? request : { ...request, payload: {} }))
        .statusCode;
    });
    expect([...found.users].sort(), `${method} ${url}`).toEqual([...users].sort());
    expect([found.services, found.anonymous]).toEqual([[], false]);
  }
});
