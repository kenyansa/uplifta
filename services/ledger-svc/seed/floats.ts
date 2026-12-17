// What rails hold for us in the demo. In real life finance pays it in, and
// recon-svc books it from the bank statement (PLAN 4.1).
import type { Pool } from "@uplifta/db";
import { convert, money } from "@uplifta/money";
import { LEDGER } from "../src/audit.ts";
import { FUND_CURRENCY, FX_CLEARING, RAILS, generalReserve, railFloat } from "../src/chart.ts";
import { latestRate } from "../src/fx.ts";
import { isBooked, post } from "../src/posting.ts";

/** For each rail: some 400 of the demo's Kenyan payments. */
const FLOAT = money(1_000_000n, FUND_CURRENCY);

/** Fills every rail's float from our own money. Once: a second run adds nothing. */
export async function seedFloats(pool: Pool, float = FLOAT): Promise<number> {
  let filled = 0;
  for (const [rail, currency] of Object.entries(RAILS)) {
    const source = { sourceType: "demo_float", sourceId: rail, postingKind: "filled" };
    if (await isBooked(pool, source)) continue;
    const rate = await latestRate(pool, FUND_CURRENCY, currency);
    if (rate === undefined) throw new Error(`no rate from ${FUND_CURRENCY} to ${currency}`);
    const local = convert(float, rate).converted;
    await post(
      pool,
      {
        ...source,
        fxRateId: rate.id,
        lines: [
          { account: FX_CLEARING, side: "debit", amount: float },
          { account: generalReserve(FUND_CURRENCY), side: "credit", amount: float },
          { account: railFloat(rail, currency), side: "debit", amount: local },
          { account: FX_CLEARING, side: "credit", amount: local },
        ],
      },
      LEDGER,
    );
    filled++;
  }
  return filled;
}
