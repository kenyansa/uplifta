import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { latestRate, openErApi, rateById, snapshotRates } from "../src/fx.ts";
import { fxProvider } from "../src/server.ts";
import { startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
});
afterAll(() => ledger.close());

// As the provider writes it: more digits than a float can hold, on purpose.
const body = (kes = "130.2698240000000001", extra = "") => `{
  "result": "success", "time_last_update_unix": 1797292951, "base_code": "USD",
  "rates": {"USD":1,"GBP":0.777627,"EUR":0.929898,"JPY":161.759058,"CAD":1.442386,"AUD":1.547332,
  "CHF":0.865966,"KES":${kes},"UGX":4147.830711,"TZS":2688.271147,"MWK":1742.3623${extra}}}`;

const provider = (text: string, status = 200) =>
  openErApi({ fetch: () => Promise.resolve(new Response(text, { status })) });
const withBwp = body(undefined, ',"BWP":14.436644');

describe("rates from open.er-api.com", () => {
  it("are saved exactly as quoted, never through a float", async () => {
    expect(await snapshotRates(ledger.pool, provider(withBwp))).toBe(11);
    const rate = await latestRate(ledger.pool, "USD", "KES");
    expect(rate).toMatchObject({
      id: "open-er-api:USD-KES:2026-12-15T00:02:31.000Z",
      source: "open-er-api",
      numerator: 1_302_698_240_000_000_001n,
      denominator: 10n ** 16n,
    });
  });

  it("add nothing when fetched again", async () => {
    expect(await snapshotRates(ledger.pool, provider(withBwp))).toBe(0);
  });

  it("leave the rates that conversions already recorded as they were", async () => {
    expect(await rateById(ledger.pool, "seed:USD-KES:2026-12-01T00:00:00.000Z")).toMatchObject({
      numerator: 521n,
      denominator: 4n,
    });
  });

  it("are all refused when one is missing or malformed, or the answer is an error", async () => {
    const count = async () =>
      (await ledger.pool.query<{ n: bigint }>("SELECT count(*) AS n FROM fx_rates")).rows[0]?.n;
    const before = await count();
    const later = (text: string) => text.replace("1797292951", "1797379351");
    for (const bad of [
      provider(later(body())), // no BWP
      provider(later(withBwp.replace("1742.3623", "-1"))),
      provider(later(withBwp.replace("1742.3623", "0"))),
      provider(later(withBwp.replace("success", "error"))),
      provider("<html>", 200),
      provider(later(withBwp), 503),
    ]) {
      await expect(snapshotRates(ledger.pool, bad)).rejects.toThrow();
    }
    expect(await count()).toBe(before);
  });
});

describe("FX_PROVIDER", () => {
  it("is off by default, and refuses a name it does not know", () => {
    expect(fxProvider(undefined)).toBeUndefined();
    expect(fxProvider("")).toBeUndefined();
    expect(fxProvider("open-er-api")?.name).toBe("open-er-api");
    expect(() => fxProvider("openerapi")).toThrow(/FX_PROVIDER/);
  });
});
