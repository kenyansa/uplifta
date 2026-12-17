// Vodacom's M-Pesa Open API (Tanzania). It pays while we wait and sends no
// callbacks. Written from what is known without its portal; PLAN 4.2 checks it.
import { z } from "zod";
import type { CallbackBook } from "./callbacks.ts";
import { read, session, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import { NOT_FOUND, NOT_SENT, PENDING, createRail, digits, failed, phoneOf } from "./rail.ts";
import { CallbackRefused, type FailureCode, type PayoutRail } from "./types.ts";

export interface VodacomOptions {
  http: RailHttp;
  callbacks: CallbackBook;
  /** Encrypted with Vodacom's public key. */
  apiKey: string;
  serviceProviderCode: string;
}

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
/** Codes that mean for certain that no money moved. INS-1 and INS-9 do not. */
const FAILURES: Record<string, FailureCode> = {
  "INS-5": "cancelled",
  "INS-6": "refused",
  "INS-15": "amount_not_allowed",
  "INS-2006": "insufficient_float",
  "INS-2051": "account_not_found",
};
const SESSION_S = 1200;

export function vodacom(options: VodacomOptions): PayoutRail {
  const { http, serviceProviderCode } = options;
  const path = "/ipg/v2/vodacomTZN";
  const signedIn = session(async () => {
    const answer = await http.send(`${path}/getSession/`, {
      headers: { authorization: `Bearer ${options.apiKey}`, origin: "*" },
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
    limits: limitsOf("mpesa-tz", { callbackWithinS: null }),

    async pay(bearer, { reference, units, to }) {
      const answer = await http.send(`${path}/b2cPayment/`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, origin: "*" },
        body: {
          input_Amount: units,
          input_Country: "TZN",
          input_Currency: "TZS",
          input_CustomerMSISDN: digits(phoneOf(to)),
          input_ServiceProviderCode: serviceProviderCode,
          input_ThirdPartyConversationID: reference,
          input_TransactionReference: reference.slice(0, 8),
          input_PaymentItemsDesc: "Cash transfer",
        },
      });
      if (answer.status === 401) signedIn.forget();
      if (answer.status === 401 || answer.status === 429) return NOT_SENT;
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
      const query = new URLSearchParams({
        input_QueryReference: reference,
        input_ServiceProviderCode: serviceProviderCode,
        input_ThirdPartyConversationID: reference,
        input_Country: "TZN",
      });
      const answer = await http.send(`${path}/queryTransactionStatus/?${query.toString()}`, {
        headers: { authorization: `Bearer ${bearer}`, origin: "*" },
      });
      if (answer.status === 401) signedIn.forget();
      const told = read(answered, answer.json);
      if (told?.output_ResponseCode === UNKNOWN_PAYMENT) return NOT_FOUND;
      if (told?.output_ResponseCode !== OK || told.output_ThirdPartyConversationID !== reference) {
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
