// Books gifts from donation-svc's events: what came in, what the gateway
// keeps, and what goes back. Beside the accounts, it keeps what is left of
// each gift (gifts.ts).
import type { EventOf, donationEvents } from "@uplifta/contracts";
import { PoisonMessageError, type Handler } from "@uplifta/inbox";
import { negate, type Money } from "@uplifta/money";
import { LEDGER } from "./audit.ts";
import { gatewayReceivable, processingFees, unallocatedDonations } from "./chart.ts";
import { LedgerError } from "./errors.ts";
import { checkDisputed, checkLeft, lockGift, moveGift, recordGift } from "./gifts.ts";
import { isBooked, move, postEntry, type Line, type Posting } from "./posting.ts";
import { bookRefund, releaseHold } from "./refunds.ts";

type Definition = (typeof donationEvents)["definitions"][number];
export type DonationEvent = EventOf<Definition>;

/** Refunds are booked from their holds (refunds.ts). A declined payment moves no money. */
type Booked = Exclude<
  DonationEvent,
  | { type: "donation.refunded" }
  | { type: "donation.refund_failed" }
  | { type: "donation.payment_declined" }
>;

/** The entry an event asks for; undefined when it moves no money. */
function postingFor(event: Booked): Posting | undefined {
  const entry = (
    sourceType: string,
    sourceId: string,
    postingKind: string,
    lines: Line[],
  ): Posting | undefined =>
    lines.length === 0 ? undefined : { sourceType, sourceId, postingKind, fxRateId: null, lines };

  switch (event.type) {
    case "donation.succeeded": {
      const { donation_id, amount } = event.payload;
      const { currency } = amount;
      return entry("donation", donation_id, "received", [
        ...move(gatewayReceivable(currency), unallocatedDonations(currency), amount),
        // Versions 1 and 2 knew no fee. Nothing ever sent them.
        ...("fee" in event.payload
          ? move(processingFees(currency), gatewayReceivable(currency), event.payload.fee)
          : []),
      ]);
    }
    case "donation.disputed": {
      const { dispute_id, amount } = event.payload;
      const { currency } = amount;
      return entry(
        "donation_dispute",
        dispute_id,
        "disputed",
        move(unallocatedDonations(currency), gatewayReceivable(currency), amount),
      );
    }
    case "donation.dispute_closed": {
      const { dispute_id, reinstated } = event.payload;
      const { currency } = reinstated;
      return entry(
        "donation_dispute",
        dispute_id,
        "reinstated",
        move(gatewayReceivable(currency), unallocatedDonations(currency), reinstated),
      );
    }
  }
}

/**
 * Books one donation event. An entry the books refuse is refused every time,
 * so it goes to the dead-letter topic at once for a person to look at; any
 * other error, such as a database that is down, is retried.
 */
export const bookDonation: Handler<Definition> = async (client, event) => {
  try {
    if (event.type === "donation.payment_declined") return;
    if (event.type === "donation.refunded") {
      const { refund_id, donation_id, amount, fee_returned } = event.payload;
      await bookRefund(client, {
        refundId: refund_id,
        donationId: donation_id,
        amount,
        feeReturned: fee_returned,
      });
      return;
    }
    if (event.type === "donation.refund_failed") {
      const { refund_id, donation_id } = event.payload;
      await releaseHold(client, { refundId: refund_id, donationId: donation_id });
      return;
    }
    const posting = postingFor(event);
    if (posting === undefined) return;
    if (event.type === "donation.succeeded") {
      const { entry, created } = await postEntry(client, posting, LEDGER);
      if (created) await recordGift(client, entry.id, event.payload);
      return;
    }
    const { donation_id: donationId } = event.payload;
    await lockGift(client, donationId);
    // Booked before: what is left of the gift was changed then, too.
    if (await isBooked(client, posting)) return;
    let change: Money;
    if (event.type === "donation.dispute_closed") {
      const { dispute_id, reinstated } = event.payload;
      await checkDisputed(client, donationId, dispute_id, reinstated);
      change = reinstated;
    } else {
      await checkLeft(client, donationId, event.payload.amount);
      change = negate(event.payload.amount);
    }
    const { entry } = await postEntry(client, posting, LEDGER);
    await moveGift(client, { entryId: entry.id, donationId, change });
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    throw new PoisonMessageError(`the ledger refused ${event.type}: ${error.code}`, {
      cause: error,
    });
  }
};
