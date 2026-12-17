import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { whoMayCall } from "@uplifta/auth/testing";
import { createPool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { simulatorCredential } from "@uplifta/rails";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { ALL_RAILS, DEFAULTS, type Settings } from "../src/settings.ts";
import { SECRET, startSimulator } from "./helpers.ts";

let world: Awaited<ReturnType<typeof startSimulator>>;
beforeAll(async () => {
  world = await startSimulator();
});
afterAll(() => world.stop());
beforeEach(() => world.pool.query("TRUNCATE rail_settings, payments, callbacks, outbox"));

const admin = async () => ({
  authorization: `Bearer ${await world.auth.userContext({ id: "boss", roles: ["admin"] }, "rail-simulator")}`,
});
const change = async (rail: string, payload: object) =>
  world.app.inject({ method: "PUT", url: `/settings/${rail}`, headers: await admin(), payload });

const body = (over: object = {}) => ({
  reference: randomUUID(),
  amount: { amount_minor: "150000", currency: "KES" },
  to: { account: "0100123456789", bank_code: "BANK01" },
  callback_url: `${world.callbackBaseUrl}/x`,
  ...over,
});

describe("settings", () => {
  it("every rail behaves until told otherwise", async () => {
    const { rails } = (await world.app.inject({ url: "/settings", headers: await admin() })).json<{
      rails: { rail: string; settings: Settings }[];
    }>();
    expect(rails.map(({ rail }) => rail)).toEqual(ALL_RAILS);
    for (const { settings } of rails) expect(settings).toEqual(DEFAULTS);
  });

  it("are changed for one rail, and audited once, with who did it", async () => {
    const settings = { ...DEFAULTS, lost_answers: 30 };
    for (let n = 0; n < 2; n++) expect((await change("mtn-ug", settings)).statusCode).toBe(200);
    expect(await world.simulator.settings("mtn-ug")).toEqual(settings);
    expect(await world.simulator.settings("airtel-ug")).toEqual(DEFAULTS);
    const { rows } = await world.pool.query<{ payload: { payload: object } }>(
      "SELECT payload FROM outbox WHERE topic = 'audit.events'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.payload).toMatchObject({
      action: "rail_simulator.settings_changed",
      actor: { type: "user", id: "boss" },
      target: { type: "simulated_rail", id: "mtn-ug" },
    });
  });

  it("must be complete and make sense", async () => {
    const { latency_ms: _left, ...incomplete } = DEFAULTS;
    for (const wrong of [
      { ...DEFAULTS, lost_answers: 101 },
      { ...DEFAULTS, settle_ms: -1 },
      { ...DEFAULTS, chaos: 5 },
      incomplete,
    ]) {
      expect((await change("mtn-ug", wrong)).statusCode).toBe(400);
    }
    expect((await change("cash", DEFAULTS)).statusCode).toBe(400);
  });

  it("only admins change them, and only recon-svc reads statements", async () => {
    const may = (method: "GET" | "PUT", url: string) =>
      whoMayCall(
        world.auth,
        "rail-simulator",
        async (headers) =>
          (
            await world.app.inject({
              method,
              url,
              headers,
              ...(method === "PUT" && { payload: {} }),
            })
          ).statusCode,
      );
    const admins = { users: ["admin"], services: [], anonymous: false };
    expect(await may("PUT", "/settings/mtn-ug")).toEqual(admins);
    expect(await may("GET", "/settings")).toEqual(admins);
    expect(await may("GET", "/statements/mtn-ug/2026-12-17")).toEqual({
      users: [],
      services: ["recon-svc"],
      anonymous: false,
    });
  });
});

describe("the simulated providers", () => {
  const pay = (payload: object, key = simulatorCredential(SECRET, "bank-ke")) =>
    world.app.inject({
      method: "POST",
      url: "/simple/bank-ke/payments",
      headers: { authorization: `Bearer ${key}` },
      payload,
    });

  it("let nobody in without their own sign-in", async () => {
    expect((await pay(body())).statusCode).toBe(202);
    for (const key of ["x", simulatorCredential(SECRET, "bank-bw")]) {
      expect((await pay(body(), key)).statusCode).toBe(401);
    }
    const expired = `${String(Date.now() - 1)}.${"0".repeat(64)}`;
    for (const path of [
      "/daraja/mpesa/transactionstatus/v1/query",
      "/mtn/disbursement/v1_0/transfer",
      "/airtel/standard/v3/disbursements",
      "/vodacom/ipg/v2/vodacomTZN/b2cPayment/",
    ]) {
      const answer = await world.app.inject({
        method: "POST",
        url: path,
        headers: { authorization: `Bearer ${expired}` },
        payload: {},
      });
      // MTN's headers are looked at first.
      expect([400, 401], path).toContain(answer.statusCode);
    }
  });

  it("call back nowhere but to us", async () => {
    for (const callback_url of ["http://169.254.169.254/x", "https://example.org", "nonsense"]) {
      const answer = await pay(body({ callback_url }));
      expect(answer.statusCode).toBe(400);
      expect(answer.json()).toMatchObject({ code: "invalid_callback_host" });
    }
    expect((await world.pool.query("SELECT 1 FROM payments")).rows).toEqual([]);
  });

  it("send each callback once, also when two copies of the service look for them", async () => {
    world.received.length = 0;
    await change("bank-ke", { ...DEFAULTS, latency_ms: 0, settle_ms: 100 });
    await Promise.all(Array.from({ length: 120 }, () => pay(body())));
    await sleep(120);
    await Promise.all([world.simulator.callBack(), world.simulator.callBack()]);
    await expect.poll(() => world.received.length).toBe(120);
    await sleep(100);
    expect(new Set(world.received.map((one) => one.body)).size).toBe(120);
    expect(world.received).toHaveLength(120);
  });

  it("go on after a callback that nobody took", async () => {
    await world.pool.query(
      `INSERT INTO callbacks (rail, reference, about, url, due_at)
       VALUES ('bank-ke', $1, 'result', 'http://127.0.0.1:1/x', now())`,
      [randomUUID()],
    );
    world.received.length = 0;
    await change("bank-ke", { ...DEFAULTS, latency_ms: 0, settle_ms: 0 });
    await pay(body());
    await expect.poll(() => world.received.length).toBe(1);
  });

  it("settings in percent happen about that often", async () => {
    await change("bank-ke", { ...DEFAULTS, latency_ms: 0, insufficient_float: 30 });
    for (let n = 0; n < 10; n++) await Promise.all(Array.from({ length: 30 }, () => pay(body())));
    const { rows } = await world.pool.query<{ failed: number }>(
      "SELECT count(*)::int AS failed FROM payments WHERE outcome = 'insufficient_float'",
    );
    // 90 expected; outside this less than once in a million runs.
    expect(rows[0]?.failed).toBeGreaterThan(48);
    expect(rows[0]?.failed).toBeLessThan(132);
  });
});

describe("the service", () => {
  it("is ready once its database answers", async () => {
    const response = await world.app.inject("/ready");
    expect(response.json()).toEqual({ status: "ready", checks: { postgres: "ok" } });
  });

  it("shuts down at once, also while callers wait for an answer that never comes", async () => {
    const pool = createPool({ url: "postgres://x:x@127.0.0.1:1/x", applicationName: "gone" });
    const other = await startSimulator();
    await other.pool.query(
      "INSERT INTO rail_settings (rail, settings, version) VALUES ('bank-ke', $1, 1)",
      [JSON.stringify({ lost_requests: 100, latency_ms: 0 })],
    );
    const waiting = fetch(`${other.baseUrl}/simple/bank-ke/payments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${simulatorCredential(SECRET, "bank-ke")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body({ callback_url: `${other.callbackBaseUrl}/x` })),
    }).then(
      () => "answered",
      () => "hung up",
    );
    await sleep(300);
    const start = Date.now();
    await other.stop();
    expect(Date.now() - start).toBeLessThan(3000);
    expect(await waiting).toBe("hung up");

    const broken = buildApp({
      version: "test",
      logger: createLogger({ service: "rail-simulator", level: "silent" }),
      pool,
      authenticate: world.auth.authenticatorOf("rail-simulator"),
      secret: SECRET,
      callbackOrigin: "http://127.0.0.1:1",
      airtelCallback: () => "http://127.0.0.1:1/x",
    });
    expect((await broken.app.inject("/ready")).statusCode).toBe(503);
    await broken.app.close();
    await pool.end();
  });
});
