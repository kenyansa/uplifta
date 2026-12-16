import { DONOR_CURRENCIES, money } from "@uplifta/money";
import { describe, expect, it } from "vitest";
import { LIMITS, RULES, decide, isSmall, type Facts } from "../src/rules.ts";
import { findListed } from "../src/sanctions.ts";

/** A first gift of 25 pounds by card, from somebody we know nothing about. */
const ordinary: Facts = {
  stage: "payment",
  method: "card",
  amount: money(2500n, "GBP"),
  knownDonor: false,
  networkBlocked: false,
  disputedCard: false,
  listed: undefined,
  fromNetwork: 1,
  withInstrument: 1,
  withEmail: 1,
  smallDeclines: 0,
  unpaidCards: 1,
};
const said = (facts: Partial<Facts>) => {
  const { outcome, rules } = decide({ ...ordinary, ...facts });
  return [outcome, ...rules];
};

describe("the donor rules", () => {
  it("let an ordinary gift through", () => {
    expect(said({})).toEqual(["allow"]);
    expect(said({ stage: "gift" })).toEqual(["allow"]);
    expect(said({ method: "mpesa", amount: money(100_000n, "KES") })).toEqual(["allow"]);
  });

  it.each<[string, Partial<Facts>, Partial<Facts>]>([
    ["card_testing", { smallDeclines: 5 }, { smallDeclines: 4 }],
    ["many_cards", { unpaidCards: 8 }, { unpaidCards: 7 }],
    ["network_velocity", { fromNetwork: 21 }, { fromNetwork: 20 }],
    ["network_velocity", { stage: "gift", fromNetwork: 61 }, { stage: "gift", fromNetwork: 60 }],
    ["instrument_velocity", { withInstrument: 11 }, { withInstrument: 10 }],
    ["email_velocity", { withEmail: 11 }, { withEmail: 10 }],
    ["blocked_network", { networkBlocked: true }, {}],
    ["disputed_card", { disputedCard: true }, {}],
    ["sanctions_list", { listed: "MOCK-001" }, {}],
  ])("%s blocks at its limit, and not before", (name, over, under) => {
    expect(said(over)).toEqual(["block", name]);
    expect(said(under)).toEqual(["allow"]);
  });

  it("ask the bank about a large first gift, but not about a known donor's", () => {
    const large = { stage: "gift", amount: money(40_000n, "GBP") } as const;
    expect(said(large)).toEqual(["verify", "unusual_amount"]);
    expect(said({ ...large, amount: money(39_999n, "GBP") })).toEqual(["allow"]);
    expect(said({ ...large, knownDonor: true })).toEqual(["allow"]);
  });

  it("do not hold a carrier's whole network against an M-Pesa donor", () => {
    const mpesa = { method: "mpesa", amount: money(100_000n, "KES") } as const;
    expect(
      said({ ...mpesa, networkBlocked: true, unpaidCards: 50, smallDeclines: 50, fromNetwork: 60 }),
    ).toEqual(["allow"]);
    expect(said({ ...mpesa, fromNetwork: LIMITS.promptsFromNetwork + 1 })).toEqual([
      "block",
      "network_velocity",
    ]);
  });

  it("name every rule that applied, and the strictest wins", () => {
    expect(
      said({ stage: "gift", amount: money(90_000n, "GBP"), networkBlocked: true, withEmail: 11 }),
    ).toEqual(["block", "blocked_network", "email_velocity", "unusual_amount"]);
  });

  it("only block a network for testing cards", () => {
    expect(decide({ ...ordinary, smallDeclines: 5 }).blocksNetwork).toBe(true);
    expect(RULES.filter((rule) => rule.blocksNetwork).map((rule) => rule.name)).toEqual([
      "card_testing",
    ]);
  });

  it("know what is small and what is unusual in every donor currency", () => {
    for (const currency of DONOR_CURRENCIES) {
      expect(isSmall(money(100n, currency)), currency).toBe(true);
      const ask = { ...ordinary, stage: "gift" as const };
      expect(decide({ ...ask, amount: money(2000n, currency) }).outcome, currency).toBe("allow");
      expect(decide({ ...ask, amount: money(6_500_000n, currency) }).outcome).toBe("verify");
    }
  });
});

describe("the sanctions list", () => {
  it.each([
    "Viktor Dragomirek",
    "DRAGOMIREK, Viktor",
    "Dr. Viktor J. Dragomirek",
    "Viktor Dragomirik",
    "Vitkor Dragomirek",
    "ludmil ostervangsen",
    "Ludmil Østervångsen",
  ])("finds %s", (name) => {
    expect(findListed(name)).toBeDefined();
  });

  it.each([
    "Viktor Petrov",
    "Dragomirek",
    "Ana Nightingrove",
    "Test Donor",
    "Wanjikũ Kamau",
    "",
    "李小龙",
  ])("leaves %s alone", (name) => {
    expect(findListed(name)).toBeUndefined();
  });

  it("forgives no slip in a short name", () => {
    const list = [{ id: "X", names: ["Ana Petrova"] }];
    expect(findListed("Ana Petrove", list)).toBeDefined();
    expect(findListed("Ann Petrova", list)).toBeUndefined();
  });
});
