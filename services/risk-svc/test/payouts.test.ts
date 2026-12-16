import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { PAYOUT_CURRENCY, uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { COOLING_OFF_DAYS, PAYOUT_RULES, type PayeeFacts } from "../src/payouts.ts";
import { migrationSets } from "../src/server.ts";

let auth: TestAuth;
let pool: Pool;
let app: App;
beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "risk_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "risk-test", max: 10 });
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
beforeEach(() => pool.query("TRUNCATE payout_holds, payout_screenings, outbox"));

const DAY = 24 * 3_600_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const payee = (changed: Date | null = null) => ({
  transfer_id: uuidV7(),
  beneficiary_id: uuidV7(),
  number_changed_at: changed?.toISOString() ?? null,
});
const question = (payees = [payee()], amount_minor = "300000") => ({
  screening_id: uuidV7(),
  batch_id: uuidV7(),
  programme_id: uuidV7(),
  amount: { amount_minor, currency: "KES" },
  payees,
});
async function ask(payload: object) {
  const response = await app.inject({
    method: "POST",
    url: "/payout-screenings",
    headers: { authorization: `Bearer ${await auth.serviceToken("payout-svc", "risk-svc")}` },
    payload,
  });
  return {
    status: response.statusCode,
    held: response.json<{ held?: { transfer_id: string; rules: string[] }[] }>().held,
  };
}

it("decides by rules that know every payout currency", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const held = (facts: Partial<PayeeFacts>) =>
    PAYOUT_RULES.filter((rule) =>
      rule.applies({ amount: money(300_000n, "KES"), numberChangedAt: null, now, ...facts }),
    ).map(({ name }) => name);
  const ago = (ms: number) => ({ numberChangedAt: new Date(now.getTime() - ms) });
  expect(held({})).toEqual([]);
  expect(held(ago(COOLING_OFF_DAYS * DAY - 1))).toEqual(["number_changed"]);
  expect(held(ago(COOLING_OFF_DAYS * DAY))).toEqual([]);
  for (const currency of Object.values(PAYOUT_CURRENCY)) {
    expect(held({ amount: money(100n, currency) }), currency).toEqual([]);
    expect(held({ amount: money(500_000_000n, currency) }), currency).toEqual(["unusual_amount"]);
  }
  expect(held({ amount: money(1n, "JPY") })).toEqual(["unusual_amount"]);
});

it("names whom not to pay, once per question, and audits it", async () => {
  const [fine, fresh, old] = [payee(), payee(daysAgo(1)), payee(daysAgo(30))];
  const asked = question([fine, fresh, old]);
  const first = await ask(asked);
  expect(first).toEqual({
    status: 200,
    held: [{ transfer_id: fresh.transfer_id, rules: ["number_changed"] }],
  });
  // The same question later gets the same answer, also when it would be another by now.
  const later = { ...asked, payees: asked.payees.map((p) => ({ ...p, number_changed_at: null })) };
  expect(await Promise.all([ask(later), ask(later)])).toEqual([first, first]);
  const { rows } = await pool.query<{ action: string; id: string }>(
    `SELECT payload->'payload'->>'action' AS action, aggregate_id AS id
       FROM (SELECT payload, message_key AS aggregate_id FROM outbox) o`,
  );
  expect(rows).toEqual([{ action: "payout_batch.risk_decided", id: asked.batch_id }]);

  const huge = question([payee(), payee(daysAgo(1))], "50000000");
  expect((await ask(huge)).held?.map(({ rules }) => rules)).toEqual(
    expect.arrayContaining([["unusual_amount"], ["number_changed", "unusual_amount"]]),
  );
});

it("answers payout-svc and nobody else, and only whole questions", async () => {
  const may = await whoMayCall(
    auth,
    "risk-svc",
    async (headers) =>
      (await app.inject({ method: "POST", url: "/payout-screenings", headers, payload: {} }))
        .statusCode,
  );
  expect(may).toEqual({ users: [], services: ["payout-svc"], anonymous: false });
  expect((await ask(question([]))).status).toBe(400);
  expect((await ask(question(Array.from({ length: 1001 }, () => payee())))).status).toBe(400);
  expect((await ask(question(Array.from({ length: 1000 }, () => payee())))).status).toBe(200);
});
