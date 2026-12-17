import { PAYOUT_CURRENCY, RAILS, type Rail } from "@uplifta/contracts";
import { minorUnitScale, money } from "@uplifta/money";
import type { RailLimits } from "./types.ts";

/**
 * The least and most that one payment can be, in whole units. Rough figures
 * for the simulator: take the provider's own when a real one is connected.
 */
const AMOUNTS: Record<Rail, readonly [min: bigint, max: bigint]> = {
  "mpesa-ke": [10n, 250_000n],
  "airtel-ke": [10n, 250_000n],
  "bank-ke": [100n, 999_999n],
  "mtn-ug": [500n, 5_000_000n],
  "airtel-ug": [500n, 5_000_000n],
  "mpesa-tz": [1000n, 5_000_000n],
  "airtel-tz": [1000n, 5_000_000n],
  "airtel-mw": [100n, 750_000n],
  "mpamba-mw": [100n, 750_000n],
  "orange-bw": [10n, 10_000n],
  "bank-bw": [10n, 500_000n],
};

/** §13 asks for 50 a second on each rail. */
export function limitsOf(rail: Rail, own: Partial<RailLimits> = {}): RailLimits {
  const currency = PAYOUT_CURRENCY[RAILS[rail].country];
  const units = (n: bigint) => money(n * minorUnitScale(currency), currency);
  const [min, max] = AMOUNTS[rail];
  return {
    perSecond: 50,
    concurrent: 10,
    min: units(min),
    max: units(max),
    callbackWithinS: 120,
    notFoundIsFinalAfterS: 120,
    ...own,
  };
}
