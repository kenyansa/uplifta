// The demo's donors: made-up gifts in every currency we take. They go through
// the service's own code, from the first screening to the receipt number, with
// a gateway that always says yes. No card, no phone, no sandbox and no email.
import { createHash } from "node:crypto";
import { allocate, money, type CurrencyCode, type Money } from "@uplifta/money";
import {
  ITSELF,
  confirmDonation,
  createDonation,
  sync,
  type Donation,
  type Engine,
} from "../src/donations.ts";
import type { GatewayName, PaymentGateway } from "../src/gateway.ts";

export interface DemoGift {
  amount: Money;
  /** Whose programme it is for. Null: where it is needed most, for finance to decide. */
  country: "KE" | "MW" | null;
}
const gift = (
  minor: bigint,
  currency: CurrencyCode,
  country: DemoGift["country"] = null,
): DemoGift => ({ amount: money(minor, currency), country });

/**
 * About $1,150 for Kenya and $800 for Malawi: enough for a first batch of each.
 * No pounds wait for finance, because the £50 of the demo script should be the
 * only ones: allocations take the oldest gifts first.
 */
export const GIFTS: readonly DemoGift[] = [
  gift(25_000n, "GBP", "KE"),
  gift(30_000n, "EUR", "KE"),
  gift(4_000_000n, "KES", "KE"),
  gift(500_000n, "KES", "KE"),
  gift(12_000n, "CAD", "KE"),
  gift(6_000n, "GBP", "KE"),
  gift(40_000n, "USD", "MW"),
  gift(45_000n, "JPY", "MW"),
  gift(10_000n, "CHF", "MW"),
  gift(2_500n, "GBP", "MW"),
  gift(15_000n, "USD"),
  gift(7_500n, "EUR"),
  gift(10_000n, "AUD"),
  gift(10_000n, "JPY"),
  gift(5_000n, "CHF"),
  gift(2_000n, "USD"),
];

const orderOf = (donationId: string) => `DEMO-${donationId}`;

/** Says yes to everything. What it does not do, the seed never asks for. */
function agreeable(name: GatewayName, method: PaymentGateway["method"]): PaymentGateway {
  const never = () => Promise.reject(new Error("the demo's gateway only takes gifts"));
  return {
    name,
    method,
    can: { monthly: false },
    refundsByWebhook: false,
    askAfterS: 60,
    createIntent: ({ donationId }) => Promise.resolve({ reference: orderOf(donationId) }),
    async confirm({ donationId, screen }) {
      // Each donor has a card or phone of their own.
      const refused = await screen({ instrument: `demo:${donationId}` });
      return refused ?? { outcome: "accepted" };
    },
    fetchStatus: never,
    refundable: () => false,
    refund: never,
    fetchDispute: never,
    recentDisputes: () => Promise.resolve([]),
    forgetCard: never,
    parseWebhook: () => Promise.resolve(undefined),
  };
}

/** About what PayPal keeps of a card payment. Safaricom reports no fee. */
function feeOf({ amount, gateway }: Donation): Money {
  const [fee] = allocate(amount, gateway === "paypal" ? [29n, 971n] : [0n, 1n]);
  if (fee === undefined) throw new Error("no fee");
  return fee;
}

/** Safe to run again, also after it was cut short. Returns how many gifts were added. */
export async function seedGifts(
  engine: Omit<Engine, "gateways">,
  programmes: Readonly<Record<"KE" | "MW", string>>,
  gifts: readonly DemoGift[] = GIFTS,
): Promise<number> {
  const demo: Engine = {
    ...engine,
    gateways: { paypal: agreeable("paypal", "card"), daraja: agreeable("daraja", "mpesa") },
  };
  let added = 0;
  const give = async (n: number, { amount, country }: DemoGift): Promise<void> => {
    const requestKey = createHash("sha256")
      .update(`uplifta-demo:gift:${String(n)}`)
      .digest("hex");
    let donation = await createDonation(demo, {
      donor: null,
      amount,
      schedule: "one_off",
      restriction:
        country === null
          ? { kind: "unrestricted" }
          : { kind: "programme", programme_id: programmes[country] },
      gateway: amount.currency === "KES" ? "daraja" : "paypal",
      receiptEmail: null,
      donorName: null,
      network: null,
      requestKey,
      requestHash: requestKey,
    });
    if (donation.succeededAt !== null) return;
    donation = await confirmDonation(demo, donation, ITSELF, { network: null });
    if (donation.status !== "processing") {
      throw new Error(
        `demo gift ${String(n)} is ${donation.status}: ${donation.failureCode ?? ""}`,
      );
    }
    await sync(demo, donation.id, {
      reference: orderOf(donation.id),
      status: {
        payment: {
          reference: `DEMO-PAID-${donation.id}`,
          state: "paid",
          amount: donation.amount,
          fee: feeOf(donation),
          receipt: undefined,
          failureCode: undefined,
        },
        refunds: [],
        card: undefined,
      },
    });
    added++;
  };
  const done = await Promise.allSettled(gifts.map((each, n) => give(n, each)));
  for (const each of done) if (each.status === "rejected") throw each.reason;
  return added;
}
