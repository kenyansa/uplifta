// What a gift can be. The page's address holds the choices, so that a donor
// who goes away to sign in comes back to the same gift.
import { useQuery } from "@tanstack/react-query";
import { compare, format, fromMinor, parse, type CurrencyCode, type Money } from "@uplifta/money";
import { useSearchParams } from "react-router";
import { COUNTRIES, api, type Country, type GivingOptions, type Schedule } from "./api.ts";
import { text } from "./text.ts";

export const useGivingOptions = () =>
  useQuery({ queryKey: ["giving-options"], queryFn: api.givingOptions, staleTime: 10 * 60_000 });

const USUAL: readonly string[] = ["10", "25", "50", "100"];
const PRESETS: Partial<Record<CurrencyCode, readonly string[]>> = {
  JPY: ["1500", "3000", "5000", "10000"],
  KES: ["500", "1000", "2500", "5000"],
};
export const presetsFor = (currency: CurrencyCode) => PRESETS[currency] ?? USUAL;

export interface GiftChoices {
  currency: CurrencyCode;
  amount: string;
  schedule: Schedule;
  country: Country | null;
}

/** The donor's own currency, as far as their browser tells where they are. */
function usualCurrency(): CurrencyCode {
  const region = new Intl.Locale(navigator.language).region ?? "";
  const known: Record<string, CurrencyCode> = {
    GB: "GBP",
    US: "USD",
    CA: "CAD",
    AU: "AUD",
    JP: "JPY",
    CH: "CHF",
    KE: "KES",
    DE: "EUR",
    FR: "EUR",
    IE: "EUR",
    NL: "EUR",
    ES: "EUR",
    IT: "EUR",
    BE: "EUR",
    AT: "EUR",
  };
  return known[region] ?? "USD";
}

export function useGiftChoices(options: GivingOptions | undefined) {
  const [params, setParams] = useSearchParams();
  const offered = options?.currencies.map((entry) => entry.currency);
  const wanted = (params.get("currency") ?? usualCurrency()) as CurrencyCode;
  const currency = offered === undefined || offered.includes(wanted) ? wanted : "USD";
  const country = params.get("country") as Country | null;
  const choices: GiftChoices = {
    currency,
    amount: params.get("amount") ?? presetsFor(currency)[1] ?? "",
    schedule: params.get("schedule") === "monthly" ? "monthly" : "one_off",
    country: country !== null && COUNTRIES.includes(country) ? country : null,
  };
  const choose = (change: Partial<GiftChoices>) => {
    setParams(toParams({ ...choices, ...change }), { replace: true, preventScrollReset: true });
  };
  return { choices, choose };
}

export function toParams({ currency, amount, schedule, country }: GiftChoices): URLSearchParams {
  return new URLSearchParams({
    currency,
    amount,
    ...(schedule === "monthly" ? { schedule } : {}),
    ...(country === null ? {} : { country }),
  });
}

/** The amount as money, or what is wrong with it. Never a float (§5.1). */
export function checkAmount(
  typed: string,
  currency: CurrencyCode,
  options: GivingOptions | undefined,
): { amount: Money } | { problem: string } {
  const offer = options?.currencies.find((entry) => entry.currency === currency);
  let amount: Money;
  try {
    amount = parse(typed.trim().replace(/,(?=\d{3}(\D|$))/g, ""), currency);
  } catch {
    return {
      problem: currency === "JPY" || currency === "KES" ? text.give.whole : text.give.decimals,
    };
  }
  if (currency === "KES" && amount.amount % 100n !== 0n) return { problem: text.give.whole };
  if (offer !== undefined) {
    const min = fromMinor(offer.min_minor, currency);
    const max = fromMinor(offer.max_minor, currency);
    if (compare(amount, min) < 0 || compare(amount, max) > 0) {
      return { problem: text.give.range(format(min), format(max)) };
    }
  }
  return { amount };
}
