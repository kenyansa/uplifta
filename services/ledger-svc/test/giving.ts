// Gives gifts to a test's ledger, and looks at what became of them.
import {
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationRefundFailedV1,
  DonationRefundedV1,
  DonationSucceededV3,
  createEvent,
  donationEvents,
  encodeEvent,
  events,
  uuidV7,
} from "@uplifta/contracts";
import { processOnce } from "@uplifta/inbox";
import { money, type CurrencyCode } from "@uplifta/money";
import { getAccount } from "../src/accounts.ts";
import { allocate, openProgramme, type Programme } from "../src/allocations.ts";
import { LEDGER } from "../src/audit.ts";
import { bookDonation, type DonationEvent } from "../src/donations.ts";
import type { Restriction } from "../src/gifts.ts";
import type { TestLedger } from "./helpers.ts";

export const ANYWHERE: Restriction = { kind: "unrestricted" };
export const IN = (country: Programme["country"]): Restriction => ({ kind: "country", country });
export const FOR = ({ id }: Programme): Restriction => ({ kind: "programme", programme_id: id });
export const finance = { type: "user", id: "finance-1" } as const;

export function giving(current: () => TestLedger) {
  async function programme(country: Programme["country"]): Promise<Programme> {
    const opened = { id: uuidV7(), country };
    await openProgramme(current().pool, opened, LEDGER);
    return opened;
  }

  let offset = 0n;
  const deliver = (event: DonationEvent) => {
    const definition = donationEvents.definitions.find(
      (d) => d.type === event.type && d.version === event.version,
    );
    if (definition === undefined) throw new Error("unknown event");
    return processOnce(current().pool, {
      consumer: "ledger-svc",
      registry: donationEvents,
      message: {
        topic: "donation.events",
        partition: 0,
        offset: offset++,
        value: JSON.stringify(encodeEvent(definition, event as never)),
        headers: {},
      },
      handler: bookDonation,
    });
  };

  const about = (donation_id: string) => ({
    producer: "donation-svc",
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    aggregate_id: donation_id,
  });
  const base = (donation_id: string) => ({
    donation_id,
    donor_id: uuidV7(),
    gateway: "paypal" as const,
    gateway_reference: "X1",
  });
  async function give(amount: bigint, currency: CurrencyCode, restriction = ANYWHERE, fee = 0n) {
    const id = uuidV7();
    await deliver(
      createEvent(DonationSucceededV3, {
        ...about(id),
        aggregate_version: 1,
        payload: {
          ...base(id),
          amount: money(amount, currency),
          fee: money(fee, currency),
          method: "card",
          schedule: "one_off",
          restriction,
          receipt_number: "UPL-2026-000001",
        },
      }),
    );
    return id;
  }
  let version = 1;
  const refund = (id: string, amount: bigint, currency: CurrencyCode, refund_id = uuidV7()) =>
    deliver(
      createEvent(DonationRefundedV1, {
        ...about(id),
        aggregate_version: ++version,
        payload: {
          ...base(id),
          refund_id,
          amount: money(amount, currency),
          fee_returned: money(0n, currency),
        },
      }),
    );
  const dispute = (id: string, dispute_id: string, amount: bigint, currency: CurrencyCode) =>
    deliver(
      createEvent(DonationDisputedV1, {
        ...about(id),
        aggregate_version: ++version,
        payload: { ...base(id), dispute_id, amount: money(amount, currency) },
      }),
    );
  const win = (id: string, dispute_id: string, amount: bigint, currency: CurrencyCode) =>
    deliver(
      createEvent(DonationDisputeClosedV1, {
        ...about(id),
        aggregate_version: ++version,
        payload: {
          ...base(id),
          dispute_id,
          outcome: "won",
          reinstated: money(amount, currency),
        },
      }),
    );

  const held = async (account: string, currency: CurrencyCode = "USD") =>
    (await getAccount(current().pool, account)).balances.find((b) => b.currency === currency)
      ?.amount;
  const fund = ({ id }: Programme) => held(`programme_fund:${id}`);
  const left = async (id: string) => {
    const { rows } = await current().pool.query<{ available: bigint; allocated: bigint }>(
      "SELECT available, allocated FROM gifts WHERE donation_id = $1",
      [id],
    );
    return rows[0];
  };
  const byHand = (to: Programme, amount: bigint, currency: CurrencyCode, id = uuidV7()) =>
    allocate(
      current().pool,
      { id, programmeId: to.id, amount: money(amount, currency), reason: "Needed this month" },
      finance,
    );
  const sent = async (topic: string) => {
    const { rows } = await current().pool.query<{ payload: unknown }>(
      "SELECT payload FROM outbox WHERE topic = $1 ORDER BY seq",
      [topic],
    );
    return rows.map(({ payload }) => events.parse(payload));
  };

  const failRefund = (id: string, amount: bigint, currency: CurrencyCode, refund_id: string) =>
    deliver(
      createEvent(DonationRefundFailedV1, {
        ...about(id),
        aggregate_version: ++version,
        payload: {
          donation_id: id,
          donor_id: uuidV7(),
          gateway: "paypal",
          refund_id,
          amount: money(amount, currency),
        },
      }),
    );

  return { programme, give, refund, failRefund, dispute, win, held, fund, left, byHand, sent };
}
