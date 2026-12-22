// Insights' read models and figures (§10, ADR-0014), from a story told in
// events: through the inbox, once each, in any order.
import { encodeEvent, events } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { processOnce } from "@uplifta/inbox";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  byCurrency,
  feesInDollars,
  fraud,
  funnel,
  programmeMoney,
  publicImpact,
  railSuccess,
  recon,
  timeToCash,
} from "../src/figures.ts";
import { insightsEvents, take } from "../src/models.ts";
import { READ_MODELS, consumerName, rebuild } from "../src/rebuild.ts";
import { migrationSets } from "../src/server.ts";
import { story, type Story } from "./story.ts";

const pools: Pool[] = [];
async function freshDatabase(): Promise<Pool> {
  const url = await createTestDatabase(inject("pgUrl"), "insights_svc");
  await migrate({ url, sets: migrationSets });
  const pool = createPool({ url, applicationName: "insights-test" });
  pools.push(pool);
  return pool;
}
afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
});

let offset = 0n;
async function tell(pool: Pool, told: Story, consumer = "insights-svc"): Promise<string[]> {
  const results: string[] = [];
  for (const event of told) {
    const definition = events.find(event.type, event.version);
    if (definition === undefined) throw new Error(`no definition for ${event.type}`);
    results.push(
      await processOnce(pool, {
        consumer,
        registry: insightsEvents,
        handler: take,
        message: {
          topic: definition.topic,
          partition: 0,
          offset: offset++,
          value: JSON.stringify(encodeEvent(definition, event as never)),
          headers: {},
        },
      }),
    );
  }
  return results;
}

/** Every read model, row by row, in a stable order. */
async function snapshot(pool: Pool): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of READ_MODELS) {
    const { rows } = await pool.query(`SELECT * FROM ${table} t ORDER BY t::text`);
    out[table] = rows;
  }
  return out;
}

function shuffled<T>(all: readonly T[], seed: number): T[] {
  const out = [...all];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const { cast, events: told } = story();
let pool: Pool;
beforeAll(async () => {
  pool = await freshDatabase();
  await tell(pool, told);
});

describe("the read models", () => {
  it("count money from the ledger's own lines, by programme (D44)", async () => {
    const byProgramme = new Map((await programmeMoney(pool)).map((p) => [p.programmeId, p]));
    // Kenya: $126 in; twelve payments of $10 reserved, eleven paid, one released.
    expect(byProgramme.get(cast.programmes.ke)).toMatchObject({
      country: "KE",
      received: { amount: 12_600n, currency: "USD" },
      delivered: { amount: 11_000n, currency: "USD" },
    });
    expect(byProgramme.get(cast.programmes.mw)).toMatchObject({
      received: { amount: 5_000n },
      delivered: { amount: 3_000n },
    });
    const scoped = await programmeMoney(pool, { countries: ["MW"], programmes: ["*"] });
    expect(scoped.map((p) => p.programmeId)).toEqual([cast.programmes.mw]);
  });

  it("count gifts and fees in their currencies, and fees in dollars at the gifts' own rate", async () => {
    const currencies = await byCurrency(pool);
    expect(currencies).toEqual([
      {
        currency: "GBP",
        raised: { amount: 10_000n, currency: "GBP" },
        fees: { amount: 320n, currency: "GBP" },
      },
      {
        currency: "USD",
        raised: { amount: 5_000n, currency: "USD" },
        fees: { amount: 175n, currency: "USD" },
      },
    ]);
    // £3.20 at the $1.26 that £1 was allocated at, and $1.75.
    expect(await feesInDollars(pool, currencies)).toEqual({
      total: { amount: 578n, currency: "USD" },
      withoutRate: [],
    });
  });

  it("follow families from census to cash, by programme", async () => {
    expect(await funnel(pool)).toEqual(
      [
        {
          programmeId: cast.programmes.ke,
          country: "KE",
          censused: 13,
          enrolled: 12,
          verified: 12,
          approved: 12,
          paid: 11,
        },
        {
          programmeId: cast.programmes.mw,
          country: "MW",
          censused: 3,
          enrolled: 3,
          verified: 3,
          approved: 3,
          paid: 3,
        },
      ].sort((a, b) => (a.country + a.programmeId < b.country + b.programmeId ? -1 : 1)),
    );
    const times = new Map((await timeToCash(pool, "country")).map((t) => [t.key, t]));
    expect(times.get("KE")).toEqual({ key: "KE", people: 11, averageDays: 2, medianDays: 2 });
    expect(times.get("MW")).toEqual({ key: "MW", people: 3, averageDays: 1, medianDays: 1 });
  });

  it("know each rail's success, fraud losses and reconciliation", async () => {
    expect(await railSuccess(pool)).toEqual([
      { rail: "airtel-mw", paid: 3, failed: 0, pending: 0, successRate: 1 },
      { rail: "mpesa-ke", paid: 11, failed: 1, pending: 0, successRate: 0.916666 },
    ]);
    expect(await fraud(pool)).toEqual([
      {
        key: "KE",
        openCases: 1,
        paid: { amount: 1_419_000n, currency: "KES" },
        lost: { amount: 0n, currency: "KES" },
        rate: 0,
      },
      {
        key: "MW",
        openCases: 1,
        paid: { amount: 52_050n, currency: "MWK" },
        lost: { amount: 17_350n, currency: "MWK" },
        rate: 0.333333,
      },
    ]);
    // The later match of the day replaced the earlier.
    expect(await recon(pool, "2026-11-01", new Date("2026-12-12T00:00:00Z"))).toEqual([
      {
        rail: "mpesa-ke",
        items: 11,
        matched: 10,
        matchRate: 0.90909,
        openCases: 1,
        overdueCases: 1,
      },
    ]);
    expect(await recon(pool, "2026-11-01", new Date("2026-12-08T00:00:00Z"))).toMatchObject([
      { overdueCases: 0 },
    ]);
  });

  it("come out the same whatever order the events arrive in", async () => {
    const expected = await snapshot(pool);
    for (const seed of [1, 7, 42]) {
      const other = await freshDatabase();
      await tell(other, shuffled(told, seed));
      expect(await snapshot(other)).toEqual(expected);
    }
  });

  it("take each event once, however often it comes", async () => {
    const before = await snapshot(pool);
    const again = await tell(pool, told);
    expect(new Set(again)).toEqual(new Set(["duplicate"]));
    expect(await snapshot(pool)).toEqual(before);
  });

  it("are dropped and built again the same, as a new consumer (ADR-0014)", async () => {
    const other = await freshDatabase();
    await tell(other, told);
    const before = await snapshot(other);
    const before_ = await publicImpact(other);
    expect(await consumerName(other)).toBe("insights-svc");
    expect(await rebuild(other)).toBe("insights-svc-g2");
    for (const table of READ_MODELS) {
      expect((await other.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([
        { n: 0 },
      ]);
    }
    await tell(other, told, await consumerName(other));
    expect(await snapshot(other)).toEqual(before);
    expect(await publicImpact(other)).toEqual(before_);
  });
});

describe("the public figures (D46)", () => {
  it("hide a country of fewer than 10 families, and the one that would give it away", async () => {
    const impact = await publicImpact(pool);
    // Malawi has 3 families; Kenya's 11 would give Malawi's away from the total.
    expect(impact).toMatchObject({
      raised: { amount: 17_600n, currency: "USD" },
      delivered: { amount: 14_000n, currency: "USD" },
      beneficiaries: 14,
      countries: 2,
      averageDaysToCash: 1.8,
      fraudLossRate: 0.071429,
    });
    expect(impact.byCountry).toEqual([
      {
        country: "KE",
        raised: { amount: 12_600n, currency: "USD" },
        beneficiaries: null,
        delivered: null,
        averageDaysToCash: null,
        fraudLossRate: null,
      },
      {
        country: "MW",
        raised: { amount: 5_000n, currency: "USD" },
        beneficiaries: null,
        delivered: null,
        averageDaysToCash: null,
        fraudLossRate: null,
      },
    ]);
    expect(impact.updatedAt).toEqual(new Date("2026-12-07T08:00:00.000Z"));
  });

  it("show a country of 10 or more once nothing smaller would be given away", async () => {
    const other = await freshDatabase();
    const kenyaOnly = told.filter(
      (event) =>
        !JSON.stringify(event.payload, (_, v: unknown) =>
          typeof v === "bigint" ? String(v) : v,
        ).includes(cast.programmes.mw),
    );
    await tell(other, kenyaOnly);
    const impact = await publicImpact(other);
    expect(impact.byCountry).toEqual([
      {
        country: "KE",
        raised: { amount: 12_600n, currency: "USD" },
        beneficiaries: 11,
        delivered: { amount: 11_000n, currency: "USD" },
        averageDaysToCash: 2,
        fraudLossRate: 0,
      },
    ]);
    expect(impact).toMatchObject({ beneficiaries: 11, countries: 1, fraudLossRate: 0 });
  });
});
