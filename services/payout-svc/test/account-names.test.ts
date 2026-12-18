// Whose account it is, for the registry (EGR-5).
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { createPool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { RailUnclear, simulatedRail } from "@uplifta/rails";
import type { App } from "@uplifta/service";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { railsFrom } from "../src/rails.ts";

const SECRET = "a secret for tests that is long enough";
const no = () => Promise.reject(new Error("not asked here"));
const lines: string[] = [];
let answer: () => Promise<string | undefined> = () => Promise.resolve("Achieng Quillfeather");
let auth: TestAuth;
let app: App;
// Never connected to: looking up a name needs no database.
const pool = createPool({ url: "postgres://nobody@127.0.0.1:1/none", applicationName: "test" });
beforeAll(async () => {
  auth = await createTestAuth();
  const at = {
    baseUrl: "http://127.0.0.1:1",
    secret: SECRET,
    callbackBaseUrl: "http://127.0.0.1:1",
  };
  app = buildApp({
    version: "test",
    logger: createLogger({
      service: "payout-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    registry: { cycle: no, payees: no, payee: no },
    ledger: { latestRate: no },
    authenticate: auth.authenticatorOf("payout-svc"),
    rails: new Map([
      ["airtel-ke", { ...simulatedRail("airtel-ke", at), lookupAccountName: () => answer() }],
      ["mpesa-ke", simulatedRail("mpesa-ke", at)],
    ]),
    wake: () => undefined,
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const PHONE = "+254199000001";
async function ask(payload: object) {
  const token = await auth.serviceToken("registry-svc", "payout-svc");
  const headers = { authorization: `Bearer ${token}` };
  const response = await app.inject({ method: "POST", url: "/account-names", headers, payload });
  return { http: response.statusCode, ...response.json<object>() };
}

it("tells found, nobody, cannot tell and did not answer apart, and logs none of it", async () => {
  const body = { rail: "airtel-ke", phone: PHONE };
  expect(await ask(body)).toEqual({ http: 200, account: "found", name: "Achieng Quillfeather" });
  answer = () => Promise.resolve(undefined);
  expect(await ask(body)).toEqual({ http: 200, account: "not_found", name: null });
  answer = () => Promise.reject(new RailUnclear("no answer"));
  expect(await ask(body)).toMatchObject({ http: 503, code: "rail_unavailable" });
  const unsupported = { http: 200, account: "not_supported", name: null };
  expect(await ask({ rail: "mpesa-ke", phone: PHONE })).toEqual(unsupported);
  expect(await ask({ rail: "bank-ke", phone: PHONE })).toMatchObject({ code: "wrong_payee" });
  expect(lines.join("")).not.toMatch(/199000001|Quillfeather/);
});

it("does not take a sandbox's test names for our people's", () => {
  const rails = railsFrom({
    RAIL_SIMULATOR_SECRET: SECRET,
    PAYOUT_SANDBOXES: "mtn-ug",
    MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY: "key",
    MTN_MOMO_API_USER: "user",
    MTN_MOMO_API_KEY: "secret",
  });
  expect(rails.get("mtn-ug")).not.toHaveProperty("lookupAccountName");
  expect(rails.get("airtel-ug")).toHaveProperty("lookupAccountName");
});

it("is for the registry alone", async () => {
  const found = await whoMayCall(
    auth,
    "payout-svc",
    async (headers) =>
      (await app.inject({ method: "POST", url: "/account-names", headers, payload: {} }))
        .statusCode,
  );
  expect(found).toEqual({ users: [], services: ["registry-svc"], anonymous: false });
});
