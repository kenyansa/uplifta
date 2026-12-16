import { DONOR_CURRENCIES, equals, isNegative, isPositive, sum } from "@uplifta/money";
import { z } from "zod";
import { defineEvent } from "../event.ts";
import { moneyWireOf, payoutCountry, uuidV7String } from "../wire.ts";

const given = moneyWireOf(DONOR_CURRENCIES);
/** Programme funds are held in US dollars (§2.1). */
const inFund = moneyWireOf(["USD"]);

/**
 * Gifts have become a programme's money (§2.1 step 3). It names each gift and
 * what it was worth, so that donors can be told where their gift went. The
 * parts always add up to the whole.
 */
export const AllocationMadeV1 = defineEvent({
  type: "allocation.made",
  version: 1,
  topic: "allocation.events",
  payload: z
    .strictObject({
      allocation_id: uuidV7String,
      programme_id: uuidV7String,
      country: payoutCountry,
      amount: given.refine(isPositive, "must be more than zero"),
      /** What the fund received. */
      fund_amount: inFund.refine(isPositive, "must be more than zero"),
      /** The locked rate (LED-4); null for gifts in the fund's own currency. */
      fx_rate_id: z.string().min(1).max(100).nullable(),
      gifts: z
        .array(
          z.strictObject({
            donation_id: uuidV7String,
            /** This much of the gift: not always all of it. */
            amount: given.refine(isPositive, "must be more than zero"),
            /** A very small part can be worth less than a cent. */
            fund_amount: inFund.refine((m) => !isNegative(m), "must not be below zero"),
          }),
        )
        .min(1)
        .max(1000),
    })
    .refine(
      ({ amount, fund_amount, gifts }) =>
        gifts.every((gift) => gift.amount.currency === amount.currency) &&
        equals(
          sum(
            gifts.map((gift) => gift.amount),
            amount.currency,
          ),
          amount,
        ) &&
        equals(
          sum(
            gifts.map((gift) => gift.fund_amount),
            fund_amount.currency,
          ),
          fund_amount,
        ),
      "the gifts must add up to the allocation",
    ),
});

/**
 * A gift has left a programme again because it is being refunded, before any
 * of it was paid out. The programme is short of `fund_amount` once more.
 */
export const AllocationReversedV1 = defineEvent({
  type: "allocation.reversed",
  version: 1,
  topic: "allocation.events",
  payload: z.strictObject({
    allocation_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    donation_id: uuidV7String,
    refund_id: uuidV7String,
    amount: given.refine(isPositive, "must be more than zero"),
    fund_amount: inFund.refine((m) => !isNegative(m), "must not be below zero"),
    /** The rate it was allocated at: it goes back at the same one. */
    fx_rate_id: z.string().min(1).max(100).nullable(),
  }),
});
