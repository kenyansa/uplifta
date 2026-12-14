import { MoneyError } from "./errors.ts";
import { money, type Money } from "./money.ts";

/**
 * Splits an amount by integer ratios so the parts always add up to exactly
 * the original: no minor unit is lost or created (ADR-0003 §6).
 *
 * Largest-remainder method: each part first gets its exact share rounded
 * down; the minor units left over go one each to the parts with the largest
 * remainders, ties to the earlier part. Every part is within one minor unit
 * of its exact share, and a zero ratio always gets zero. A negative amount is
 * split as the mirror image of the positive one.
 *
 * @example allocate(GBP 100.00, [1n, 1n, 1n]) -> [33.34, 33.33, 33.33]
 */
export function allocate(m: Money, ratios: readonly bigint[]): Money[] {
  if (ratios.length === 0) {
    throw new MoneyError("INVALID_RATIOS", "At least one ratio is required");
  }
  let total = 0n;
  for (const ratio of ratios) {
    if (typeof ratio !== "bigint" || ratio < 0n) {
      throw new MoneyError("INVALID_RATIOS", "Ratios must be non-negative bigint whole numbers");
    }
    total += ratio;
  }
  if (total === 0n) {
    throw new MoneyError("INVALID_RATIOS", "At least one ratio must be positive");
  }

  const negative = m.amount < 0n;
  const absolute = negative ? -m.amount : m.amount;

  const shares = ratios.map((ratio) => (absolute * ratio) / total);
  const remainders = ratios.map((ratio) => (absolute * ratio) % total);
  let leftover = absolute - shares.reduce((a, b) => a + b, 0n);

  // Indices by remainder, largest first; the sort is stable, so ties keep index order.
  const order = ratios
    .map((_, index) => index)
    .sort((a, b) => {
      const ra = remainders[a] ?? 0n;
      const rb = remainders[b] ?? 0n;
      return ra === rb ? 0 : ra > rb ? -1 : 1;
    });
  for (const index of order) {
    if (leftover === 0n) break;
    shares[index] = (shares[index] ?? 0n) + 1n;
    leftover -= 1n;
  }

  return shares.map((share) => money(negative ? -share : share, m.currency));
}
