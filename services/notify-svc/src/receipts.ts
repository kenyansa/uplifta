// Asks donation-svc about one gift. The address passes through and is not kept.
import { giftRestriction, moneyWire } from "@uplifta/contracts";
import { z } from "zod";
import type { FindReceipt } from "./emails.ts";

const answer = z.object({
  email: z.string().nullable(),
  donation: z.object({
    amount: moneyWire,
    schedule: z.enum(["one_off", "monthly"]),
    restriction: giftRestriction,
    gateway: z.string(),
    card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
    receipt_number: z.string(),
    succeeded_at: z.string(),
  }),
});

const BRANDS: Record<string, string> = { VISA: "Visa", MASTERCARD: "Mastercard", AMEX: "Amex" };

export function httpReceipts(options: {
  baseUrl: string;
  token: () => Promise<string>;
}): FindReceipt {
  return async (donationId) => {
    const response = await fetch(`${options.baseUrl}/donations/${donationId}/receipt`, {
      headers: { authorization: `Bearer ${await options.token()}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`donation-svc answered HTTP ${String(response.status)}`);
    const { email, donation } = answer.parse(await response.json());
    const { card, restriction } = donation;
    return {
      email,
      gift: {
        amount: donation.amount,
        receiptNumber: donation.receipt_number,
        succeededAt: new Date(donation.succeeded_at),
        monthly: donation.schedule === "monthly",
        country: restriction.kind === "country" ? restriction.country : null,
        paidWith:
          donation.gateway === "daraja"
            ? "M-Pesa"
            : card === null
              ? "your card"
              : `${BRANDS[card.brand] ?? "card"} ending in ${card.last4}`,
      },
    };
  };
}
