import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { seedFloats } from "../seed/floats.ts";
import { getAccount } from "../src/accounts.ts";
import { checkBalances } from "../src/balance-check.ts";
import { RAILS, railFloat } from "../src/chart.ts";
import { startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
});
afterAll(() => ledger.close());

it("the demo's floats are filled once, and the books balance", async () => {
  const rails = Object.entries(RAILS);
  expect(await seedFloats(ledger.pool)).toBe(rails.length);
  expect(await seedFloats(ledger.pool)).toBe(0);
  for (const [rail, currency] of rails) {
    const { balances } = await getAccount(ledger.pool, railFloat(rail, currency));
    expect(balances[0]?.amount, rail).toBeGreaterThan(0n);
  }
  const kenya = await getAccount(ledger.pool, "rail_float:mpesa-ke:KES");
  expect(kenya.balances).toMatchObject([{ amount: 130_250_000n, currency: "KES" }]);
  expect(await checkBalances(ledger.pool)).toEqual({
    mismatches: [],
    unbalancedEntries: [],
  });
});
