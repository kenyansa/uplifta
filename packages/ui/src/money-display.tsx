import { format, type Money } from "@uplifta/money";

export interface MoneyDisplayProps {
  value: Money;
  /** The reader's locale, for separators. Default "en". */
  locale?: string;
}

/**
 * An amount, always with its currency code and the currency's own decimals,
 * in digits of equal width so columns line up (§11.3). Never wraps.
 */
export function MoneyDisplay({ value, locale = "en" }: MoneyDisplayProps) {
  return <span className="whitespace-nowrap tabular-nums">{format(value, locale)}</span>;
}
