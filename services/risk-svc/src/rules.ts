// The donor rules (spec §6.3). Each looks at what is known about one try and
// says whether it applies. To change how strict we are, change this file;
// reading the facts and keeping the decision is done in screening.ts.
import { compare, money, type CurrencyCode, type Money } from "@uplifta/money";

export type Stage = "gift" | "payment";
export type Method = "card" | "mpesa";
export type Outcome = "allow" | "verify" | "block";

/** What is known when a rule looks. Counts include the try itself. */
export interface Facts {
  stage: Stage;
  method: Method;
  amount: Money;
  /** The donor has signed in and paid before. Anyone can type an address, so that does not count. */
  knownDonor: boolean;
  networkBlocked: boolean;
  /** This card was disputed before, and the dispute is open or lost. */
  disputedCard: boolean;
  /** The entry of the sanctions list that the name is like. */
  listed: string | undefined;
  /** Tries of this stage from the same network in the last ten minutes. */
  fromNetwork: number;
  /** Tries of this stage in the last hour with the same card or phone, or email address. */
  withInstrument: number;
  withEmail: number;
  /**
   * In the last hour, of one network, email or donor, whichever has most:
   * small gifts that were declined, and different cards that have not paid.
   */
  smallDeclines: number;
  unpaidCards: number;
}

export interface Rule {
  name: string;
  outcome: Exclude<Outcome, "allow">;
  applies(facts: Facts): boolean;
  /** Also refuse cards from this network for a while. */
  blocksNetwork?: boolean;
}

type Amounts = Partial<Record<CurrencyCode, bigint>>;
/** About 10 dollars, in minor units. */
const SMALL: Amounts = {
  USD: 1_000n,
  GBP: 1_000n,
  EUR: 1_000n,
  CAD: 1_500n,
  AUD: 1_500n,
  CHF: 1_000n,
  JPY: 1_500n,
  KES: 130_000n,
};
/** About 500 dollars. */
const UNUSUAL: Amounts = {
  USD: 50_000n,
  GBP: 40_000n,
  EUR: 50_000n,
  CAD: 70_000n,
  AUD: 75_000n,
  CHF: 45_000n,
  JPY: 75_000n,
  KES: 6_500_000n,
};

/** A currency nobody has put in a table is never small, and always unusual. */
const atLeast = (amount: Money, table: Amounts) =>
  compare(amount, money(table[amount.currency] ?? 0n, amount.currency)) >= 0;
export const isSmall = (amount: Money) =>
  compare(amount, money(SMALL[amount.currency] ?? 0n, amount.currency)) <= 0;

/**
 * A network is an address, or for IPv6 a whole line. An office or a fundraising
 * evening can share one, and all phones of a carrier do. So networks get the
 * widest limits, and M-Pesa, which Kenyans use from their phones, wider still.
 */
export const LIMITS = {
  giftsFromNetwork: 60,
  cardsFromNetwork: 20,
  promptsFromNetwork: 60,
  withInstrument: 10,
  withEmail: 10,
  smallDeclines: 5,
  unpaidCards: 8,
} as const;

/** How long a network that tested cards is refused, unless a risk analyst lifts it. */
export const BLOCK_HOURS = 24;

export const RULES: readonly Rule[] = [
  {
    name: "blocked_network",
    outcome: "block",
    applies: ({ method, networkBlocked }) => method === "card" && networkBlocked,
  },
  {
    name: "sanctions_list",
    outcome: "block",
    applies: ({ listed }) => listed !== undefined,
  },
  {
    name: "disputed_card",
    outcome: "block",
    applies: ({ disputedCard }) => disputedCard,
  },
  {
    // Whoever tests stolen cards gives little, and mostly hears no.
    name: "card_testing",
    outcome: "block",
    blocksNetwork: true,
    applies: ({ stage, method, smallDeclines }) =>
      stage === "payment" && method === "card" && smallDeclines >= LIMITS.smallDeclines,
  },
  {
    // A decline takes seconds to reach us. This stops those who try many at
    // once. It does not block the network: once the gifts are paid, it is over.
    name: "many_cards",
    outcome: "block",
    applies: ({ stage, method, unpaidCards }) =>
      stage === "payment" && method === "card" && unpaidCards >= LIMITS.unpaidCards,
  },
  {
    name: "network_velocity",
    outcome: "block",
    applies: ({ stage, method, fromNetwork }) =>
      fromNetwork >
      (stage === "gift"
        ? LIMITS.giftsFromNetwork
        : method === "card"
          ? LIMITS.cardsFromNetwork
          : LIMITS.promptsFromNetwork),
  },
  {
    name: "instrument_velocity",
    outcome: "block",
    applies: ({ withInstrument }) => withInstrument > LIMITS.withInstrument,
  },
  {
    name: "email_velocity",
    outcome: "block",
    applies: ({ withEmail }) => withEmail > LIMITS.withEmail,
  },
  {
    // Their bank asks whether it is really them. M-Pesa always asks for the PIN.
    name: "unusual_amount",
    outcome: "verify",
    applies: ({ stage, method, knownDonor, amount }) =>
      stage === "gift" && method === "card" && !knownDonor && atLeast(amount, UNUSUAL),
  },
];

export interface Decision {
  outcome: Outcome;
  /** Every rule that applied. */
  rules: string[];
  blocksNetwork: boolean;
}

/** The strictest of the rules that apply wins. */
export function decide(facts: Facts, rules: readonly Rule[] = RULES): Decision {
  const applied = rules.filter((rule) => rule.applies(facts));
  return {
    outcome: applied.some((rule) => rule.outcome === "block")
      ? "block"
      : applied.length > 0
        ? "verify"
        : "allow",
    rules: applied.map((rule) => rule.name),
    blocksNetwork: applied.some((rule) => rule.blocksNetwork === true),
  };
}
