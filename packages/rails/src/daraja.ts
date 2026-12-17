// Safaricom's Daraja, M-Pesa B2C (Kenya). It answers everything by callback,
// also questions about a payment. docs/sandboxes.md has what its sandbox was
// seen to do, which is not always what its documentation says.
import { z } from "zod";
import type { CallbackBook } from "./callbacks.ts";
import { basic, read, reported, session, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import {
  NOT_FOUND,
  NOT_SENT,
  PENDING,
  createRail,
  digits,
  failed,
  phoneOf,
  type NotFound,
} from "./rail.ts";
import {
  CallbackRefused,
  RailUnclear,
  type Failed,
  type FailureCode,
  type Paid,
  type PayoutRail,
  type Pending,
  type RailLimits,
} from "./types.ts";

export interface DarajaOptions {
  http: RailHttp;
  callbacks: CallbackBook;
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  initiatorName: string;
  /** The initiator's password, encrypted with Safaricom's certificate. */
  securityCredential: string;
  /** In a sandbox: the one number that gets every payment. */
  payInstead?: string;
  limits?: RailLimits;
  account?: string;
}

const code = z.union([z.string(), z.number()]).transform(String);
const token = z.object({ access_token: z.string(), expires_in: z.coerce.number() });
const accepted = z.object({ ResponseCode: code });
const refusal = z.object({ errorCode: z.string(), errorMessage: z.string() });
const result = z.object({
  Result: z.object({
    ResultCode: code,
    OriginatorConversationID: z.string(),
    ResultParameters: z
      .object({
        ResultParameter: z.array(z.object({ Key: z.string(), Value: z.unknown().optional() })),
      })
      .optional(),
  }),
});

/** Comes with an HTTP 404. The sandbox says 401 as well. */
const INVALID_TOKEN = "404.001.03";
/** Results that mean for certain that no money moved. */
const FAILURES: Record<string, FailureCode> = {
  "1": "insufficient_float",
  "2": "amount_not_allowed",
  "3": "amount_not_allowed",
  "4": "limit_reached",
  "8": "limit_reached",
  "2020": "amount_not_allowed",
  "2040": "account_not_found",
  SFC_IC0003: "account_not_found",
  // About ourselves: our account or our credentials. Trying again does not help.
  "11": "not_permitted",
  "21": "not_permitted",
  "2001": "not_permitted",
  "2006": "not_permitted",
  "2028": "not_permitted",
  "8006": "not_permitted",
};
const PAYMENT_ID = "OriginatorConversationID";
const NO_SUCH_PAYMENT = "2033";

/** `2547... - Jane Doe`: only the name. */
const nameIn = (value: unknown) =>
  typeof value === "string" ? /^\S+ - (.+)$/.exec(value)?.[1] : undefined;

export function daraja(options: DarajaOptions): PayoutRail {
  const { http, callbacks, shortcode, initiatorName, securityCredential } = options;
  const signedIn = session(async () => {
    const answer = await http.send("/oauth/v1/generate?grant_type=client_credentials", {
      headers: { authorization: basic(options.consumerKey, options.consumerSecret) },
    });
    const found = read(token, answer.json);
    if (answer.status !== 200 || found === undefined) throw unclear(answer, "a sign-in");
    return { token: found.access_token, expiresInS: found.expires_in };
  });
  const post = async (path: string, bearer: string, body: object) => {
    const answer = await http.send(path, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body,
    });
    const expired =
      answer.status === 401 || read(refusal, answer.json)?.errorCode === INVALID_TOKEN;
    if (expired) signedIn.forget();
    return { ...answer, expired };
  };

  function paid(value: (key: string) => unknown, keys: [amount: string, receipt: string]): Paid {
    const receipt = value(keys[1]);
    if (typeof receipt !== "string" || receipt === "") {
      throw new RailUnclear("paid, but without a receipt");
    }
    const accountName = nameIn(value("ReceiverPartyPublicName") ?? value("CreditPartyName"));
    return {
      state: "paid",
      railId: receipt,
      amount: reported(value(keys[0]), "KES"),
      ...(accountName === undefined ? {} : { accountName }),
    };
  }

  return createRail({
    rail: "mpesa-ke",
    account: options.account,
    http,
    session: signedIn,
    callbacks,
    limits: options.limits ?? limitsOf("mpesa-ke"),
    asksByCallback: true,

    async pay(bearer, { reference, units, to }) {
      const answer = await post("/mpesa/b2c/v3/paymentrequest", bearer, {
        OriginatorConversationID: reference,
        InitiatorName: initiatorName,
        SecurityCredential: securityCredential,
        CommandID: "BusinessPayment",
        Amount: units,
        PartyA: shortcode,
        PartyB: options.payInstead ?? digits(phoneOf(to)),
        Remarks: "Cash transfer",
        QueueTimeOutURL: callbacks.address("timeout", reference),
        ResultURL: callbacks.address("result", reference),
      });
      if (answer.status === 200 && read(accepted, answer.json)?.ResponseCode === "0") {
        return PENDING;
      }
      if (answer.expired || answer.status === 429) return NOT_SENT;
      const no = read(refusal, answer.json);
      // Sent before: how that one went is what counts.
      if (no !== undefined && /duplicate/i.test(no.errorMessage)) return PENDING;
      if (answer.status === 400 && no !== undefined) return failed("refused");
      throw unclear(answer, "a payment");
    },

    async ask(bearer, reference) {
      const answer = await post("/mpesa/transactionstatus/v1/query", bearer, {
        Initiator: initiatorName,
        SecurityCredential: securityCredential,
        CommandID: "TransactionStatusQuery",
        TransactionID: "",
        // Not `OriginatorConversationID`, as when paying: that is an HTTP 500.
        OriginalConversationID: reference,
        PartyA: shortcode,
        IdentifierType: "4",
        ResultURL: callbacks.address("status", reference),
        QueueTimeOutURL: callbacks.address("timeout", reference),
        Remarks: "Status",
        Occasion: "",
      });
      if (answer.status === 200 && read(accepted, answer.json)?.ResponseCode === "0") {
        return { state: "asked" };
      }
      throw unclear(answer, "a status query");
    },

    hear(kind, body, named) {
      if (named === undefined) throw new CallbackRefused("its address names no payment");
      // A request of ours waited too long in a queue. That says nothing about the money.
      if (kind === "timeout") return { reference: named, status: PENDING };
      const told = read(result, body)?.Result;
      if (told === undefined) throw new CallbackRefused("not a result");
      const value = (key: string) =>
        told.ResultParameters?.ResultParameter.find(({ Key }) => Key === key)?.Value;
      // The id of an answer to a question is the question's own. The payment's
      // is inside, or missing if there is no such payment.
      const about = kind === "result" ? told.OriginatorConversationID : value(PAYMENT_ID);
      const say = (status: Paid | Failed | Pending | NotFound) => ({
        reference: typeof about === "string" ? about : named,
        status,
      });
      if (kind === "result") {
        if (told.ResultCode === "0") {
          return say(paid(value, ["TransactionAmount", "TransactionReceipt"]));
        }
        const why = FAILURES[told.ResultCode];
        if (why !== undefined) return say(failed(why));
        throw new RailUnclear("a payment result we do not know");
      }
      // Here the code is about the question. Any but 0 says nothing about the
      // payment, except that there is none.
      if (told.ResultCode === NO_SUCH_PAYMENT) return say(NOT_FOUND);
      if (told.ResultCode !== "0") throw new RailUnclear("the status query did not work");
      switch (value("TransactionStatus")) {
        case "Completed":
          return say(paid(value, ["Amount", "ReceiptNo"]));
        case "Failed":
        case "Declined":
          return say(failed("refused"));
        case "Cancelled":
          return say(failed("cancelled"));
        case "Expired":
          return say(failed("expired"));
        default:
          return say(PENDING);
      }
    },

    statement: {
      railId: "Receipt No.",
      reference: "Originator Conversation ID",
      amount: "Withdrawn",
      at: "Completion Time",
      utcOffsetHours: 3,
    },
  });
}
