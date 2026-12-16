import { compare, money, type CurrencyCode, type Money } from "@uplifta/money";

/**
 * What a gift may be, in minor units. Less than `min`, and the fee eats it;
 * more than `max`, and it needs a conversation. KES is paid by M-Pesa, which
 * takes at most 250,000 shillings at once; the others by card (D17). From
 * `large` on, about 1,000 dollars, we need the donor's name for the sanctions
 * list, and the gift waits if risk-svc does not answer (§5.7, §6.3).
 */
export const LIMITS: Partial<Record<CurrencyCode, { min: bigint; max: bigint; large: bigint }>> = {
  USD: { min: 100n, max: 1_000_000n, large: 100_000n },
  GBP: { min: 100n, max: 1_000_000n, large: 80_000n },
  EUR: { min: 100n, max: 1_000_000n, large: 90_000n },
  CAD: { min: 100n, max: 1_000_000n, large: 140_000n },
  AUD: { min: 100n, max: 1_000_000n, large: 150_000n },
  CHF: { min: 100n, max: 1_000_000n, large: 90_000n },
  JPY: { min: 100n, max: 1_500_000n, large: 150_000n },
  KES: { min: 1_000n, max: 25_000_000n, large: 13_000_000n },
};

export const isLarge = (amount: Money): boolean =>
  compare(amount, money(LIMITS[amount.currency]?.large ?? 0n, amount.currency)) >= 0;
