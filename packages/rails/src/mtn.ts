// MTN MoMo Disbursements (Uganda). docs/sandboxes.md has what its sandbox was
// seen to do.
import { z } from "zod";
import type { CallbackBook } from "./callbacks.ts";
import { basic, read, reported, session, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import { NOT_FOUND, NOT_SENT, PENDING, createRail, digits, failed, phoneOf } from "./rail.ts";
import {
  CallbackRefused,
  RailUnclear,
  type Destination,
  type Failed,
  type FailureCode,
  type Paid,
  type PayoutRail,
  type Pending,
  type RailLimits,
} from "./types.ts";

export interface MtnOptions {
  http: RailHttp;
  callbacks: CallbackBook;
  apiUser: string;
  apiKey: string;
  subscriptionKey: string;
  targetEnvironment: string;
  account?: string;
  limits?: RailLimits;
  /** What its sandbox wants to hear instead of what is meant. */
  sandbox?: {
    /** The only currency it knows. One of it stands for one shilling. */
    currency: string;
    payee: (phone: string) => string;
  };
}

const token = z.object({ access_token: z.string(), expires_in: z.coerce.number() });
const transfer = z.object({
  amount: z.union([z.string(), z.number()]),
  currency: z.string(),
  financialTransactionId: z.string().optional(),
  externalId: z.string(),
  status: z.string(),
  // An object with a code in some answers, the code alone in others.
  reason: z.union([z.string(), z.object({ code: z.string() })]).optional(),
});
const person = z.object({ given_name: z.string().optional(), family_name: z.string().optional() });
const problem = z.object({ code: z.string() });

const REASONS: Record<string, FailureCode> = {
  NOT_ENOUGH_FUNDS: "insufficient_float",
  PAYEE_NOT_FOUND: "account_not_found",
  PAYEE_NOT_ALLOWED_TO_RECEIVE: "not_permitted",
  NOT_ALLOWED: "not_permitted",
  PAYER_LIMIT_REACHED: "limit_reached",
  EXPIRED: "expired",
  TRANSACTION_CANCELED: "cancelled",
  APPROVAL_REJECTED: "cancelled",
  // About ourselves. Trying again does not help.
  NOT_ALLOWED_TARGET_ENVIRONMENT: "not_permitted",
  INVALID_CALLBACK_URL_HOST: "not_permitted",
  INVALID_CURRENCY: "not_permitted",
};

function statusOf(found: z.output<typeof transfer>, currency: string): Paid | Failed | Pending {
  switch (found.status) {
    case "SUCCESSFUL":
      if (found.financialTransactionId === undefined) {
        throw new RailUnclear("paid, but without an id");
      }
      if (found.currency !== currency) throw new RailUnclear("paid, but in another currency");
      return {
        state: "paid",
        railId: found.financialTransactionId,
        amount: reported(found.amount, "UGX"),
      };
    case "FAILED": {
      const reason = typeof found.reason === "object" ? found.reason.code : found.reason;
      return failed(REASONS[reason ?? ""] ?? "refused");
    }
    case "PENDING":
      return PENDING;
    default:
      throw new RailUnclear("a payment status we do not know");
  }
}

export function mtn(options: MtnOptions): PayoutRail {
  const { http, callbacks, subscriptionKey, targetEnvironment, sandbox } = options;
  const limits = options.limits ?? limitsOf("mtn-ug");
  const currency = sandbox?.currency ?? "UGX";
  const payee = (to: Destination) => sandbox?.payee(phoneOf(to)) ?? digits(phoneOf(to));
  const signedIn = session(async () => {
    const answer = await http.send("/disbursement/token/", {
      method: "POST",
      headers: {
        authorization: basic(options.apiUser, options.apiKey),
        "ocp-apim-subscription-key": subscriptionKey,
      },
    });
    const found = read(token, answer.json);
    if (answer.status !== 200 || found === undefined) throw unclear(answer, "a sign-in");
    return { token: found.access_token, expiresInS: found.expires_in };
  });
  const call = async (
    path: string,
    bearer: string,
    more: { method?: string; headers?: Record<string, string>; body?: object } = {},
  ) => {
    const answer = await http.send(`/disbursement/v1_0/${path}`, {
      ...more,
      headers: {
        authorization: `Bearer ${bearer}`,
        "ocp-apim-subscription-key": subscriptionKey,
        "x-target-environment": targetEnvironment,
        ...more.headers,
      },
    });
    if (answer.status === 401) signedIn.forget();
    return answer;
  };
  /** A 404 counts only if MTN itself says what is missing, not if the address was wrong. */
  const missing = (answer: { status: number; json: unknown }, what: string) =>
    answer.status === 404 && read(problem, answer.json)?.code === what;

  return createRail({
    rail: "mtn-ug",
    account: options.account,
    http,
    session: signedIn,
    callbacks,
    limits,

    async pay(bearer, { reference, units, to }) {
      const answer = await call("transfer", bearer, {
        method: "POST",
        headers: {
          "x-reference-id": reference,
          // It takes only addresses on the host that our API user was made with.
          ...(limits.callbackWithinS === null
            ? {}
            : { "x-callback-url": callbacks.address("result", reference) }),
        },
        body: {
          amount: units,
          currency,
          externalId: reference,
          payee: { partyIdType: "MSISDN", partyId: payee(to) },
          payerMessage: "Cash transfer",
          payeeNote: "Cash transfer",
        },
      });
      if (answer.status === 202) return PENDING;
      if (answer.status === 401 || answer.status === 429) return NOT_SENT;
      const code = read(problem, answer.json)?.code;
      // Sent before: how that one went is what counts.
      if (answer.status === 409 && code === "RESOURCE_ALREADY_EXIST") return PENDING;
      if (answer.status === 400) return failed("refused");
      throw unclear(answer, "a payment");
    },

    async ask(bearer, reference) {
      const answer = await call(`transfer/${reference}`, bearer);
      if (missing(answer, "RESOURCE_NOT_FOUND")) return NOT_FOUND;
      const found = read(transfer, answer.json);
      if (answer.status !== 200 || found?.externalId !== reference) {
        throw unclear(answer, "a status query");
      }
      return statusOf(found, currency);
    },

    hear(_kind, body) {
      const told = read(transfer, body);
      if (told === undefined) throw new CallbackRefused("not a transfer");
      return { reference: told.externalId, status: statusOf(told, currency) };
    },

    async nameOf(bearer, to) {
      const holder = `accountholder/msisdn/${payee(to)}`;
      // Asked for the name of somebody who is not there, it only breaks.
      const there = await call(`${holder}/active`, bearer);
      if (missing(there, "RESOURCE_NOT_FOUND")) return undefined;
      const active = read(z.object({ result: z.boolean() }), there.json)?.result;
      if (there.status !== 200 || active === undefined) throw unclear(there, "an account lookup");
      if (!active) return undefined;
      const answer = await call(`${holder}/basicuserinfo`, bearer);
      const found = read(person, answer.json);
      const name = [found?.given_name, found?.family_name].filter(Boolean).join(" ");
      if (answer.status !== 200 || name === "") throw unclear(answer, "a name lookup");
      return name;
    },

    statement: {
      railId: "Id",
      reference: "External id",
      amount: "Amount",
      at: "Date",
      utcOffsetHours: 3,
    },
  });
}
