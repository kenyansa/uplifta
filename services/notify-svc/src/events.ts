// What this service hears of, and what it makes of it.
import {
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  createRegistry,
  donationEvents,
  type EventOf,
} from "@uplifta/contracts";
import type { PoolClient } from "@uplifta/db";
import { noteEmail } from "./emails.ts";
import { noteSms } from "./sms.ts";

export const TOPICS = ["donation.events", "payout.transfer.events"];

export const notifyEvents = createRegistry([
  ...donationEvents.definitions,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
]);
type Heard = EventOf<(typeof notifyEvents)["definitions"][number]>;

/** Notes the message an event calls for, if any. */
export async function noteMessage(client: PoolClient, event: Heard): Promise<void> {
  if (event.type !== "payout.transfer_changed") return noteEmail(client, event);
  // Version 1 is from before there were messages. Those payments are long past.
  if (event.version !== 1) await noteSms(client, event);
}
