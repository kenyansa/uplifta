// Text messages through Africa's Talking's sandbox. docs/sandboxes.md has what
// it was seen to do.
import { z } from "zod";
import { SmsRefused, type SendSms } from "./sms.ts";

const SANDBOX = "https://api.sandbox.africastalking.com";
/**
 * Safaricom's own test number, so nobody's. Every message goes here, whoever
 * it is for: the sandbox refuses the demo's made-up numbers, and its simulator
 * shows one phone at a time.
 */
export const SANDBOX_PHONE = "+254708374149";

/** Sent, or on its way. */
const TAKEN = new Set([100, 101, 102]);
/** About the number: wrong, of a kind they cannot reach, blocked, or wants no messages. */
const NEVER = new Set([403, 404, 406, 409]);

const answer = z.object({
  SMSMessageData: z.object({
    Recipients: z.array(z.object({ statusCode: z.number(), messageId: z.string() })),
  }),
});

export interface AfricasTalkingOptions {
  username: string;
  apiKey: string;
  /** The phone that is open in the simulator. */
  phone?: string | undefined;
  /** A stand-in on this machine, for tests. */
  baseUrl?: string;
}

export function africasTalking({
  username,
  apiKey,
  phone = SANDBOX_PHONE,
  baseUrl = SANDBOX,
}: AfricasTalkingOptions): SendSms {
  if (username !== "sandbox") {
    throw new Error('AFRICASTALKING_USERNAME must be "sandbox": Uplifta writes to nobody');
  }
  if (apiKey === "") throw new Error("Missing AFRICASTALKING_API_KEY (docs/sandboxes.md)");
  if (!/^\+\d{9,15}$/.test(phone)) {
    throw new Error("SMS_SANDBOX_PHONE must look like +254708374149");
  }
  if (baseUrl !== SANDBOX && new URL(baseUrl).hostname !== "127.0.0.1") {
    throw new Error("Uplifta writes through the sandbox only");
  }
  return async (_phone, message) => {
    const response = await fetch(`${baseUrl}/version1/messaging`, {
      method: "POST",
      headers: { apiKey, accept: "application/json" },
      body: new URLSearchParams({ username, to: phone, message }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    // Its errors are plain text, and an answer holds the number: quote neither.
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(`Africa's Talking answered HTTP ${String(response.status)}`);
    // A refusal is HTTP 201 too. Without a recipient it is about us, not them.
    const [sent] = answer.safeParse(body).data?.SMSMessageData.Recipients ?? [];
    if (sent === undefined) throw new Error("Africa's Talking took no message");
    if (TAKEN.has(sent.statusCode)) return sent.messageId;
    const why = `status ${String(sent.statusCode)}`;
    if (NEVER.has(sent.statusCode)) throw new SmsRefused(why);
    throw new Error(`Africa's Talking did not send: ${why}`);
  };
}
