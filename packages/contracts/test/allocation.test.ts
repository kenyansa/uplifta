import { money } from "@uplifta/money";
import { describe, expect, it } from "vitest";
import { AllocationMadeV1, createEvent, encodeEvent, events, uuidV7 } from "../src/index.ts";

const gift = (pence: bigint, cents: bigint) => ({
  donation_id: uuidV7(),
  amount: money(pence, "GBP"),
  fund_amount: money(cents, "USD"),
});
const allocation = (change: object = {}) => {
  const id = uuidV7();
  return createEvent(AllocationMadeV1, {
    producer: "ledger-svc",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    aggregate_id: id,
    aggregate_version: 1,
    payload: {
      allocation_id: id,
      programme_id: uuidV7(),
      country: "MW",
      amount: money(5001n, "GBP"),
      fund_amount: money(6410n, "USD"),
      fx_rate_id: "seed:USD-GBP",
      gifts: [gift(5000n, 6410n), gift(1n, 0n)],
      ...change,
    },
  });
};

describe("allocation.made", () => {
  it("travels and comes back the same", () => {
    const event = allocation();
    expect(events.parse(JSON.parse(JSON.stringify(encodeEvent(AllocationMadeV1, event))))).toEqual(
      event,
    );
  });

  it.each([
    ["a total its gifts do not add up to", { amount: money(5000n, "GBP") }],
    ["a worth its gifts do not add up to", { fund_amount: money(6411n, "USD") }],
    ["gifts in another currency", { amount: money(5001n, "EUR") }],
    ["a fund in another currency", { fund_amount: money(6410n, "GBP") }],
    ["no gifts", { gifts: [] }],
  ])("is refused with %s", (_what, change) => {
    expect(() => allocation(change)).toThrow();
  });
});
