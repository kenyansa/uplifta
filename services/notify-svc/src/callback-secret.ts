// The secret part of Africa's Talking's callback addresses, made from
// BENEFICIARY_CALLBACK_SECRET. On its own, so that `npm run tunnel` can print
// the addresses to paste into Africa's Talking's dashboard.
import { createHmac } from "node:crypto";

export type Channel = "ussd" | "sms";

/** `cbs_` and a hex digest: the logger hides anything that starts so. */
export const callbackSecret = (secret: string, channel: Channel): string =>
  `cbs_${createHmac("sha256", secret).update(`uplifta beneficiary ${channel}`).digest("hex")}`;

/** Where the gateway takes them, under its public address. */
export const callbackPaths = (secret: string): Record<Channel, string> => ({
  ussd: `/api/beneficiary-channel/ussd/${callbackSecret(secret, "ussd")}`,
  sms: `/api/beneficiary-channel/sms/${callbackSecret(secret, "sms")}`,
});
