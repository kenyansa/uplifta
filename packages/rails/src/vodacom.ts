// Vodacom's M-Pesa Open API (Tanzania). It pays while we wait and sends no
// callbacks. What its sandbox was seen to do is in docs/sandboxes.md.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CallbackBook } from "./callbacks.ts";
import { read, session, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import { NOT_FOUND, NOT_SENT, PENDING, createRail, digits, failed, phoneOf } from "./rail.ts";
import { CallbackRefused, type FailureCode, type PayoutRail, type RailLimits } from "./types.ts";

export interface VodacomOptions {
  http: RailHttp;
  callbacks: CallbackBook;
  apiKey: string;
  serviceProviderCode: string;
  /**
   * The API key and each session key go encrypted with Vodacom's public key;
   * a session key sent as it came is refused. The simulator takes them plain.
   */
  encrypt?: (text: string) => string;
  /** Where every payment goes instead: a sandbox's test number. */
  payInstead?: string;
  account?: string;
  limits?: RailLimits;
}

/**
 * Vodacom takes our reference without its dashes, and gives it back so:
 * INS-28 for a UUID as it is written.
 */
export const vodacomReference = (reference: string): string => reference.replaceAll("-", "");

const signedInAnswer = z.object({
  output_ResponseCode: z.literal("INS-0"),
  output_SessionID: z.string(),
});
const answered = z.object({
  output_ResponseCode: z.string(),
  output_TransactionID: z.string().optional(),
  output_ThirdPartyConversationID: z.string().optional(),
  output_ResponseTransactionStatus: z.string().optional(),
});

const OK = "INS-0";
const DUPLICATE = "INS-10";
const UNKNOWN_PAYMENT = "INS-23";
/** Codes that mean for certain that no money moved. INS-1, INS-9 and INS-999 do not. */
const FAILURES: Record<string, FailureCode> = {
  "INS-5": "cancelled",
  "INS-6": "refused",
  "INS-15": "amount_not_allowed",
  "INS-2006": "insufficient_float",
  "INS-2051": "account_not_found",
  // Ours to put right, so a person sees them, not a new attempt (seen in the sandbox).
  "INS-13": "not_permitted",
  "INS-17": "not_permitted",
  "INS-28": "not_permitted",
};
/** A session key it does not take, with HTTP 400: nothing was done. */
const badSession = (json: unknown) =>
  typeof json === "object" && json !== null && "output_error" in json;
const SESSION_S = 1200;

export function vodacom(options: VodacomOptions): PayoutRail {
  const { http, serviceProviderCode, encrypt = (text: string) => text } = options;
  const path = "/ipg/v2/vodacomTZN";
  const signedIn = session(async () => {
    const answer = await http.send(`${path}/getSession/`, {
      headers: { authorization: `Bearer ${encrypt(options.apiKey)}`, origin: "*" },
    });
    const found = read(signedInAnswer, answer.json);
    if (found === undefined) throw unclear(answer, "a sign-in");
    return { token: found.output_SessionID, expiresInS: SESSION_S };
  });

  return createRail({
    rail: "mpesa-tz",
    http,
    session: signedIn,
    callbacks: options.callbacks,
    limits: options.limits ?? limitsOf("mpesa-tz", { callbackWithinS: null }),
    ...(options.account === undefined ? {} : { account: options.account }),

    async pay(bearer, { reference, units, to }) {
      const answer = await http.send(`${path}/b2cPayment/`, {
        method: "POST",
        headers: { authorization: `Bearer ${encrypt(bearer)}`, origin: "*" },
        body: {
          input_Amount: units,
          input_Country: "TZN",
          input_Currency: "TZS",
          input_CustomerMSISDN: options.payInstead ?? digits(phoneOf(to)),
          input_ServiceProviderCode: serviceProviderCode,
          input_ThirdPartyConversationID: vodacomReference(reference),
          // At most 20 characters (INS-17).
          input_TransactionReference: vodacomReference(reference).slice(0, 20),
          input_PaymentItemsDesc: "Cash transfer",
        },
      });
      const stale = answer.status === 401 || (answer.status === 400 && badSession(answer.json));
      if (stale) signedIn.forget();
      if (stale || answer.status === 429) return NOT_SENT;
      const told = read(answered, answer.json);
      const code = told?.output_ResponseCode ?? "";
      if (code === OK && told?.output_TransactionID !== undefined) {
        return { state: "paid", railId: told.output_TransactionID };
      }
      // Sent before: how that one went is what counts.
      if (code === DUPLICATE) return PENDING;
      const why = FAILURES[code];
      if (why !== undefined) return failed(why);
      throw unclear(answer, "a payment");
    },

    async ask(bearer, reference) {
      // The question has an id of its own, which the answer gives back.
      const question = vodacomReference(randomUUID());
      const query = new URLSearchParams({
        input_QueryReference: vodacomReference(reference),
        input_ServiceProviderCode: serviceProviderCode,
        input_ThirdPartyConversationID: question,
        input_Country: "TZN",
      });
      const answer = await http.send(`${path}/queryTransactionStatus/?${query.toString()}`, {
        headers: { authorization: `Bearer ${encrypt(bearer)}`, origin: "*" },
      });
      if (answer.status === 401 || (answer.status === 400 && badSession(answer.json))) {
        signedIn.forget();
      }
      const told = read(answered, answer.json);
      if (told?.output_ResponseCode === UNKNOWN_PAYMENT) return NOT_FOUND;
      // The sandbox answers every question INS-999: never knowing, it sends people.
      if (told?.output_ResponseCode !== OK || told.output_ThirdPartyConversationID !== question) {
        throw unclear(answer, "a status query");
      }
      switch (told.output_ResponseTransactionStatus) {
        case "Completed":
          if (told.output_TransactionID === undefined) throw unclear(answer, "a status query");
          return { state: "paid", railId: told.output_TransactionID };
        case "Failed":
          return failed("refused");
        case "Cancelled":
          return failed("cancelled");
        case "Expired":
          return failed("expired");
        case undefined:
        default:
          return PENDING;
      }
    },

    hear() {
      throw new CallbackRefused("this rail sends no callbacks");
    },

    statement: {
      railId: "Receipt No.",
      reference: "Third Party Conversation ID",
      amount: "Withdrawn",
      at: "Completion Time",
      utcOffsetHours: 3,
    },
  });
}
