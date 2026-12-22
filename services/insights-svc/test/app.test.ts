// What Insights answers, and to whom (§10, D44, D46, D47).
import { encodeEvent, events } from "@uplifta/contracts";
import { createTestAuth, whoMayCall } from "@uplifta/auth/testing";
import { STAFF_ROLES, type Role } from "@uplifta/auth";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { processOnce } from "@uplifta/inbox";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import type { Donors } from "../src/gifts.ts";
import { insightsEvents, take } from "../src/models.ts";
import { migrationSets } from "../src/server.ts";
import { story } from "./story.ts";

const auth = await createTestAuth();
const authenticate = auth.authenticatorOf("insights-svc");
const { cast, events: told } = story();
/** The sign-ins donation-svc knows, and its ids for them. */
const signedIn: Record<string, string> = { "sub-gbp": cast.donors.gbp, "sub-usd": cast.donors.usd };
const donors: Donors = { idOf: (subject) => Promise.resolve(signedIn[subject] ?? null) };
const now = () => new Date("2026-12-12T00:00:00Z");
let pool: Pool;
let app: App;

beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "insights_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "insights-svc-test" });
  const logger = createLogger({ service: "insights-svc", level: "silent" });
  app = buildApp({ version: "test", logger, pool, authenticate, donors, now });
  let offset = 0n;
  for (const event of told) {
    const definition = events.find(event.type, event.version);
    if (definition === undefined) throw new Error(event.type);
    await processOnce(pool, {
      consumer: "insights-svc",
      registry: insightsEvents,
      handler: take,
      message: {
        topic: definition.topic,
        partition: 0,
        offset: offset++,
        value: JSON.stringify(encodeEvent(definition, event as never)),
        headers: {},
      },
    });
  }
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function get(url: string, as?: { roles: Role[]; countries?: string[]; id?: string }) {
  const token =
    as === undefined
      ? undefined
      : await auth.userContext(
          {
            id: as.id ?? "staff-1",
            roles: as.roles,
            countries: as.countries ?? ["*"],
            programmes: ["*"],
          },
          "insights-svc",
        );
  const response = await app.inject({
    method: "GET",
    url,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
  return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
}

describe("insights-svc", () => {
  it("is healthy, and ready once its database answers", async () => {
    expect((await app.inject("/health")).json()).toEqual({
      status: "ok",
      service: "insights-svc",
      version: "test",
    });
    expect((await app.inject("/ready")).json()).toEqual({
      status: "ready",
      checks: { postgres: "ok" },
    });
  });

  it("is not ready when its database is gone", async () => {
    const gone = createPool({ url: "postgres://x:x@127.0.0.1:1/x", applicationName: "gone" });
    const logger = createLogger({ service: "insights-svc", level: "silent" });
    const broken = buildApp({ version: "test", logger, pool: gone, authenticate, donors });
    expect((await broken.inject("/ready")).statusCode).toBe(503);
    await broken.close();
    await gone.end();
  });

  it("lets only whom it should call each route", async () => {
    const send = (url: string) => async (headers: Record<string, string>) =>
      (await app.inject({ method: "GET", url, headers })).statusCode;
    expect(await whoMayCall(auth, "insights-svc", send("/impact"))).toMatchObject({
      anonymous: true,
    });
    expect(await whoMayCall(auth, "insights-svc", send("/dashboard"))).toEqual({
      users: [...STAFF_ROLES],
      services: [],
      anonymous: false,
    });
    expect(await whoMayCall(auth, "insights-svc", send("/my-gifts"))).toEqual({
      users: ["donor"],
      services: [],
      anonymous: false,
    });
    expect(await whoMayCall(auth, "insights-svc", send("/ledger-flows"))).toEqual({
      users: ["finance_maker", "finance_approver", "auditor"],
      services: [],
      anonymous: false,
    });
  });
});

describe("the public impact page (D46)", () => {
  it("is anyone's, in dollars, with small groups hidden", async () => {
    const { status, body } = await get("/impact");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      raised: { amount_minor: "17600", currency: "USD" },
      delivered: { amount_minor: "14000", currency: "USD" },
      beneficiaries: 14,
      countries: 2,
      smallest_group: 10,
      updated_at: "2026-12-07T08:00:00.000Z",
    });
    expect(body["by_country"]).toEqual([
      {
        country: "KE",
        raised: { amount_minor: "12600", currency: "USD" },
        beneficiaries: null,
        delivered: null,
        average_days_to_cash: null,
        fraud_loss_rate: null,
      },
      {
        country: "MW",
        raised: { amount_minor: "5000", currency: "USD" },
        beneficiaries: null,
        delivered: null,
        average_days_to_cash: null,
        fraud_loss_rate: null,
      },
    ]);
    // Ids of families, programmes or donors are never on it.
    const text = JSON.stringify(body);
    for (const id of [...cast.kenyans, ...cast.malawians, cast.programmes.ke, cast.donors.gbp]) {
      expect(text).not.toContain(id);
    }
  });
});

describe("the staff dashboard (D47)", () => {
  it("has the funnel, money, rails, fraud and reconciliation, for every staff role", async () => {
    const { status, body } = await get("/dashboard", { roles: ["auditor"] });
    expect(status).toBe(200);
    expect(body["programmes"]).toEqual(
      expect.arrayContaining([
        {
          programme_id: cast.programmes.ke,
          country: "KE",
          censused: 13,
          enrolled: 12,
          verified: 12,
          approved: 12,
          paid: 11,
          received: { amount_minor: "12600", currency: "USD" },
          delivered: { amount_minor: "11000", currency: "USD" },
          people_paid: 11,
          average_days_to_cash: 2,
          median_days_to_cash: 2,
        },
      ]),
    );
    expect(body["rails"]).toEqual([
      {
        rail: "airtel-mw",
        paid: 3,
        failed: 0,
        pending: 0,
        success_rate: 1,
        reconciled_items: 0,
        matched_items: 0,
        match_rate: null,
        open_recon_cases: 0,
        overdue_recon_cases: 0,
      },
      {
        rail: "mpesa-ke",
        paid: 11,
        failed: 1,
        pending: 0,
        success_rate: 0.916666,
        reconciled_items: 11,
        matched_items: 10,
        match_rate: 0.90909,
        open_recon_cases: 1,
        overdue_recon_cases: 1,
      },
    ]);
    expect(body["money"]).toEqual({
      by_currency: [
        {
          currency: "GBP",
          raised: { amount_minor: "10000", currency: "GBP" },
          fees: { amount_minor: "320", currency: "GBP" },
        },
        {
          currency: "USD",
          raised: { amount_minor: "5000", currency: "USD" },
          fees: { amount_minor: "175", currency: "USD" },
        },
      ],
      received: { amount_minor: "17600", currency: "USD" },
      delivered: { amount_minor: "14000", currency: "USD" },
      fees_in_dollars: { amount_minor: "578", currency: "USD" },
      cost_per_dollar: 0.041285,
      fees_without_rate: [],
    });
    expect(body["fraud"]).toMatchObject([
      { country: "KE", open_cases: 1, rate: 0 },
      { country: "MW", open_cases: 1, rate: 0.333333 },
    ]);
  });

  it("shows only the countries a reader works in", async () => {
    const { body } = await get("/dashboard", { roles: ["verifier"], countries: ["MW"] });
    expect((body["programmes"] as { country: string }[]).map((p) => p.country)).toEqual(["MW"]);
    expect((body["rails"] as { rail: string }[]).map((r) => r.rail)).toEqual(["airtel-mw"]);
    expect((body["fraud"] as { country: string }[]).map((f) => f.country)).toEqual(["MW"]);
    expect(body["money"]).toMatchObject({ delivered: { amount_minor: "3000" } });
    const none = await get("/dashboard", { roles: ["verifier"], countries: [] });
    expect(none.body).toMatchObject({ programmes: [], rails: [], fraud: [] });
  });
});

describe("a donor's gifts (D44)", () => {
  const asDonor = async (subject: string) => {
    const token = await auth.userContext({ id: subject, roles: ["donor"] }, "insights-svc");
    const response = await app.inject({
      method: "GET",
      url: "/my-gifts",
      headers: { authorization: `Bearer ${token}` },
    });
    return response.json<{ gifts: unknown[] }>();
  };

  it("say what each programme received of their own gifts, and nothing of anyone's family", async () => {
    expect((await asDonor("sub-gbp")).gifts).toEqual([
      {
        donation_id: cast.gifts.gbp,
        amount: { amount_minor: "10000", currency: "GBP" },
        given_at: "2026-12-01T08:00:00.000Z",
        programmes: [
          {
            programme_id: cast.programmes.ke,
            country: "KE",
            amount: { amount_minor: "10000", currency: "GBP" },
            in_dollars: { amount_minor: "12600", currency: "USD" },
            // $110 of the $126 Kenya received is paid.
            programme_delivered_share: 0.873015,
          },
        ],
      },
    ]);
    expect(JSON.stringify(await asDonor("sub-gbp"))).not.toContain(cast.gifts.usd);
  });

  it("are none for somebody who never gave", async () => {
    expect((await asDonor("sub-nobody")).gifts).toEqual([]);
  });
});

describe("the ledger's lines", () => {
  it("are summed by account, to be checked against the ledger's balances", async () => {
    const { body } = await get("/ledger-flows", { roles: ["finance_approver"] });
    const accounts = body["accounts"] as {
      account_code: string;
      debits: string;
      credits: string;
    }[];
    expect(
      accounts.find((a) => a.account_code === `payout_reserved:${cast.programmes.ke}`),
    ).toEqual({
      account_code: `payout_reserved:${cast.programmes.ke}`,
      currency: "USD",
      debits: "12000",
      credits: "12000",
    });
  });
});
