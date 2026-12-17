// Airtel Money disbursements: one API for Kenya, Uganda, Tanzania and Malawi.
// Written from what is known without an account; PLAN 4.2 checks it.
import { RAILS } from "@uplifta/contracts";
import { z } from "zod";
import { ANY, type CallbackBook } from "./callbacks.ts";
import { read, reported, session, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import {
  NOT_FOUND,
  NOT_SENT,
  PENDING,
  createRail,
  currencyOf,
  failed,
  national,
  phoneOf,
} from "./rail.ts";
import { CallbackRefused, RailUnclear, type FailureCode, type PayoutRail } from "./types.ts";

export type AirtelRail = "airtel-ke" | "airtel-ug" | "airtel-tz" | "airtel-mw";

export interface AirtelOptions {
  rail: AirtelRail;
  http: RailHttp;
  callbacks: CallbackBook;
  clientId: string;
  clientSecret: string;
  /** Encrypted with Airtel's public key. */
  pin: string;
}

const token = z.object({ access_token: z.string(), expires_in: z.coerce.number() });
const answered = z.object({
  data: z
    .object({
      transaction: z
        .object({
          id: z.string(),
          airtel_money_id: z.string().optional(),
          status: z.string(),
          amount: z.union([z.string(), z.number()]).optional(),
        })
        .optional(),
    })
    .optional(),
  status: z.object({ response_code: z.string() }),
});
const callback = z.object({
  transaction: z.object({
    id: z.string(),
    airtel_money_id: z.string().optional(),
    status_code: z.string(),
  }),
});
const user = z.object({ data: z.object({ first_name: z.string(), last_name: z.string() }) });

/** The last digits of `DP009000010xx`. Any other, 00 "ambiguous" too, is not certain. */
const CODES = {
  accepted: ["DP00900001001", "DP00900001006"],
  notFound: "DP00900001015",
  duplicate: "DP00900001017",
  // Made up: what Airtel says here is not known yet.
  noSuchUser: "DP02200000000",
};
const FAILURES: Record<string, FailureCode> = {
  DP00900001003: "limit_reached",
  DP00900001004: "amount_not_allowed",
  DP00900001007: "insufficient_float",
  DP00900001012: "account_not_found",
  DP00900001013: "refused",
};

/** Airtel has one address for all callbacks, set in its portal. This is ours. */
export const airtelCallbackAddress = (callbacks: CallbackBook) => callbacks.address("result", ANY);

export function airtel(options: AirtelOptions): PayoutRail {
  const { rail, http, callbacks } = options;
  const currency = currencyOf(rail);
  const { country } = RAILS[rail];
  const signedIn = session(async () => {
    const answer = await http.send("/auth/oauth2/token", {
      method: "POST",
      body: {
        client_id: options.clientId,
        client_secret: options.clientSecret,
        grant_type: "client_credentials",
      },
    });
    const found = read(token, answer.json);
    if (answer.status !== 200 || found === undefined) throw unclear(answer, "a sign-in");
    return { token: found.access_token, expiresInS: found.expires_in };
  });
  const call = async (path: string, bearer: string, body?: object) => {
    const answer = await http.send(`/standard/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "x-country": country,
        "x-currency": currency,
      },
      ...(body && { body }),
    });
    if (answer.status === 401) signedIn.forget();
    return answer;
  };
  const paid = (railId: string | undefined, amount?: string | number) => {
    if (railId === undefined) throw new RailUnclear("paid, but without an id");
    return {
      state: "paid" as const,
      railId,
      ...(amount === undefined ? {} : { amount: reported(amount, currency) }),
    };
  };

  return createRail({
    rail,
    http,
    session: signedIn,
    callbacks,
    limits: limitsOf(rail),

    async pay(bearer, { reference, units, to }) {
      const answer = await call("v3/disbursements", bearer, {
        payee: { msisdn: national(phoneOf(to)) },
        reference: "Cash transfer",
        pin: options.pin,
        transaction: { amount: units, id: reference, type: "B2C" },
      });
      if (answer.status === 401 || answer.status === 429) return NOT_SENT;
      const code = read(answered, answer.json)?.status.response_code ?? "";
      if (CODES.accepted.includes(code)) return PENDING;
      // Sent before: how that one went is what counts.
      if (code === CODES.duplicate) return PENDING;
      const why = FAILURES[code];
      if (why !== undefined) return failed(why);
      throw unclear(answer, "a payment");
    },

    async ask(bearer, reference) {
      const answer = await call(`v3/disbursements/${reference}`, bearer);
      const found = read(answered, answer.json);
      const code = found?.status.response_code ?? "";
      if (code === CODES.notFound) return NOT_FOUND;
      const transaction = found?.data?.transaction;
      if (transaction?.id !== reference) throw unclear(answer, "a status query");
      switch (transaction.status) {
        case "TS":
          return paid(transaction.airtel_money_id, transaction.amount);
        case "TF":
          return failed(FAILURES[code] ?? "refused");
        case "TIP":
          return PENDING;
        // TA, "ambiguous", among others.
        default:
          throw new RailUnclear("a payment status that is not certain");
      }
    },

    hear(_kind, body) {
      const told = read(callback, body)?.transaction;
      if (told === undefined) throw new CallbackRefused("not a transaction");
      switch (told.status_code) {
        case "TS":
          return { reference: told.id, status: paid(told.airtel_money_id) };
        case "TF":
          return { reference: told.id, status: failed("refused") };
        case "TIP":
          return { reference: told.id, status: PENDING };
        default:
          throw new RailUnclear("a payment status that is not certain");
      }
    },

    async nameOf(bearer, to) {
      const answer = await call(`v1/users/${national(phoneOf(to))}`, bearer);
      if (read(answered, answer.json)?.status.response_code === CODES.noSuchUser) return undefined;
      const found = read(user, answer.json)?.data;
      if (answer.status !== 200 || found === undefined) throw unclear(answer, "a name lookup");
      return `${found.first_name} ${found.last_name}`;
    },

    statement: {
      railId: "Transaction ID",
      reference: "External Reference",
      amount: "Transaction Amount",
      at: "Transaction Date",
      utcOffsetHours: rail === "airtel-mw" ? 2 : 3,
    },
  });
}
