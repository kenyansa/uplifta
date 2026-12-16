import { createEvent, donationEvents, uuidV7, type EventDefinition } from "@uplifta/contracts";
import {
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationRefundedV1,
  DonationSucceededV3,
  encodeEvent,
} from "@uplifta/contracts";
import { processOnce } from "@uplifta/inbox";
import { DONOR_CURRENCIES, money, type CurrencyCode } from "@uplifta/money";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { getAccount } from "../src/accounts.ts";
import { checkBalances } from "../src/balance-check.ts";
import { bookDonation, type DonationEvent } from "../src/donations.ts";
import { startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
});
afterAll(() => ledger.close());

const gift = (amount: bigint, fee: bigint, currency: CurrencyCode) => {
  const donation_id = uuidV7();
  const donor_id = uuidV7();
  const envelope = {
    producer: "donation-svc",
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    aggregate_id: donation_id,
  };
  const base = { donation_id, donor_id, gateway: "paypal" as const, gateway_reference: "X1" };
  return {
    succeeded: () =>
      createEvent(DonationSucceededV3, {
        ...envelope,
        aggregate_version: 2,
        payload: {
          ...base,
          amount: money(amount, currency),
          fee: money(fee, currency),
          method: "card",
          schedule: "one_off",
          restriction: { kind: "unrestricted" },
          receipt_number: "UPL-2026-000001",
        },
      }),
    refunded: (part: bigint, feeReturned = 0n) =>
      createEvent(DonationRefundedV1, {
        ...envelope,
        aggregate_version: 3,
        payload: {
          ...base,
          refund_id: uuidV7(),
          amount: money(part, currency),
          fee_returned: money(feeReturned, currency),
        },
      }),
    disputed: (dispute_id: string, part: bigint) =>
      createEvent(DonationDisputedV1, {
        ...envelope,
        aggregate_version: 3,
        payload: { ...base, dispute_id, amount: money(part, currency) },
      }),
    closed: (dispute_id: string, outcome: "won" | "lost", reinstated: bigint) =>
      createEvent(DonationDisputeClosedV1, {
        ...envelope,
        aggregate_version: 4,
        payload: { ...base, dispute_id, outcome, reinstated: money(reinstated, currency) },
      }),
  };
};

let offset = 0n;
const deliver = (event: DonationEvent) => {
  const definition = donationEvents.find(event.type, event.version) as EventDefinition;
  return processOnce(ledger.pool, {
    consumer: "ledger-svc",
    registry: donationEvents,
    message: {
      topic: "donation.events",
      partition: 0,
      offset: offset++,
      value: JSON.stringify(encodeEvent(definition, event)),
      headers: {},
    },
    handler: bookDonation,
  });
};

const balances = async (currency: CurrencyCode) => {
  const read = async (name: string) =>
    (await getAccount(ledger.pool, `${name}:${currency}`)).balances[0]?.amount;
  return {
    receivable: await read("gateway_receivable"),
    unallocated: await read("unallocated_donations"),
    fees: await read("processing_fees"),
  };
};

/** Fees that refunds cost us. */
const lost = async (currency: CurrencyCode) =>
  (await getAccount(ledger.pool, `fee_adjustments:${currency}`)).balances[0]?.amount ?? 0n;

describe("donation events in the books", () => {
  it("a gift: the whole of it is the donor's gift, and the fee is our cost", async () => {
    const event = gift(5000n, 175n, "GBP").succeeded();
    // A webhook or Kafka may repeat it.
    expect([await deliver(event), await deliver(event)]).toEqual(["processed", "duplicate"]);
    expect(await balances("GBP")).toEqual({ receivable: 4825n, unallocated: 5000n, fees: 175n });
  });

  it("an M-Pesa gift, whose fee is not known: the gift alone", async () => {
    await deliver(gift(150_000n, 0n, "KES").succeeded());
    expect(await balances("KES")).toEqual({
      receivable: 150_000n,
      unallocated: 150_000n,
      fees: 0n,
    });
  });

  it("a second event for one gift books nothing twice, even with another event id", async () => {
    const g = gift(1200n, 98n, "JPY");
    const first = g.succeeded();
    await deliver(first);
    await deliver({ ...first, event_id: uuidV7() });
    expect(await balances("JPY")).toEqual({ receivable: 1102n, unallocated: 1200n, fees: 98n });
  });

  it("refunds, in parts: the fee they cost us has its own account", async () => {
    const g = gift(1000n, 60n, "EUR");
    await deliver(g.succeeded());
    await deliver(g.refunded(400n));
    // PayPal keeps its fee: 24 of the 60 was for what went back.
    expect(await balances("EUR")).toEqual({ receivable: 540n, unallocated: 600n, fees: 36n });
    await deliver(g.refunded(600n, 10n));
    expect(await balances("EUR")).toEqual({ receivable: -50n, unallocated: 0n, fees: 0n });
    expect(await lost("EUR")).toBe(50n);
  });

  it("a dispute takes the gift away; winning brings it back, losing does not", async () => {
    const [won, lost] = [gift(700n, 0n, "CHF"), gift(900n, 0n, "CHF")];
    const [a, b] = [uuidV7(), uuidV7()];
    await deliver(won.succeeded());
    await deliver(lost.succeeded());
    await deliver(won.disputed(a, 700n));
    await deliver(lost.disputed(b, 900n));
    expect((await balances("CHF")).unallocated).toBe(0n);
    await deliver(won.closed(a, "won", 700n));
    await deliver(lost.closed(b, "lost", 0n));
    expect(await balances("CHF")).toEqual({ receivable: 700n, unallocated: 700n, fees: 0n });
  });

  it("an entry the books refuse is not retried for ever, and leaves nothing behind", async () => {
    // A gift the books never saw. Spent ones: allocations.test.ts.
    await expect(deliver(gift(1n, 0n, "AUD").refunded(1n))).rejects.toMatchObject({
      name: "PoisonMessageError",
      message: expect.stringContaining("gift_not_found") as string,
    });
    expect(await balances("AUD")).toEqual({ receivable: 0n, unallocated: 0n, fees: 0n });
  });

  it("property: whatever happens to a gift, accounts agree with what is left of it", async () => {
    const before = new Map<CurrencyCode, Awaited<ReturnType<typeof balances>>>();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...DONOR_CURRENCIES),
        fc.bigInt(1n, 10n ** 12n),
        fc.nat(100),
        fc.nat(100),
        fc.boolean(),
        async (currency, amount, feePercent, refundPercent, disputed) => {
          before.set(currency, await balances(currency));
          const start = before.get(currency);
          const lostBefore = await lost(currency);
          const fee = (amount * BigInt(feePercent)) / 100n;
          const back = (amount * BigInt(refundPercent)) / 100n;
          const g = gift(amount, fee, currency);
          await deliver(g.succeeded());
          if (back > 0n) await deliver(g.refunded(back));
          if (disputed && amount > back) {
            const id = uuidV7();
            await deliver(g.disputed(id, amount - back));
            await deliver(g.closed(id, "won", amount - back));
          }
          const end = await balances(currency);
          expect({ ...end, fees: (end.fees ?? 0n) + (await lost(currency)) }).toEqual({
            receivable: (start?.receivable ?? 0n) + amount - fee - back,
            unallocated: (start?.unallocated ?? 0n) + amount - back,
            fees: (start?.fees ?? 0n) + lostBefore + fee,
          });
        },
      ),
      { numRuns: 40 },
    );
    expect(await checkBalances(ledger.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
  });
});
