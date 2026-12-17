// The rails without a public sandbox: TNM Mpamba, Orange Money and the banks.
// Their APIs are not published, so this one is our own.
import { moneyWire, type Rail } from "@uplifta/contracts";
import { z } from "zod";
import type { CallbackBook } from "./callbacks.ts";
import { read, unclear, type RailHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import { NOT_FOUND, NOT_SENT, PENDING, createRail, currencyOf, failed } from "./rail.ts";
import {
  CallbackRefused,
  type Destination,
  type Failed,
  type FailureCode,
  type Paid,
  type PayoutRail,
  type Pending,
} from "./types.ts";

export const SIMPLE_RAILS = [
  "mpamba-mw",
  "orange-bw",
  "bank-ke",
  "bank-bw",
] as const satisfies readonly Rail[];
export type SimpleRail = (typeof SIMPLE_RAILS)[number];

export interface SimpleOptions {
  rail: SimpleRail;
  http: RailHttp;
  callbacks: CallbackBook;
  apiKey: string;
}

const payment = z
  .object({ reference: z.string(), amount: moneyWire })
  .and(
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("processing") }),
      z.object({ status: z.literal("paid"), receipt: z.string().min(1) }),
      z.object({ status: z.literal("failed"), failure: z.string() }),
    ]),
  );
const problem = z.object({ error: z.string() });

const FAILURES: Record<string, FailureCode> = {
  insufficient_float: "insufficient_float",
  account_not_found: "account_not_found",
};

function statusOf(found: z.output<typeof payment>): Paid | Failed | Pending {
  switch (found.status) {
    case "processing":
      return PENDING;
    case "paid":
      return { state: "paid", railId: found.receipt, amount: found.amount };
    case "failed":
      return failed(FAILURES[found.failure] ?? "refused");
  }
}

const wireTo = (to: Destination) =>
  "phone" in to ? { phone: to.phone } : { account: to.account, bank_code: to.bankCode };

export function simple({ rail, http, callbacks, apiKey }: SimpleOptions): PayoutRail {
  const currency = currencyOf(rail);
  const call = (path: string, bearer: string, body?: object) =>
    http.send(`/${rail}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${bearer}` },
      ...(body && { body }),
    });

  return createRail({
    rail,
    http,
    session: { token: () => Promise.resolve(apiKey), forget: () => undefined },
    callbacks,
    limits: limitsOf(rail),

    async pay(bearer, { reference, amount, to }) {
      const answer = await call("payments", bearer, {
        reference,
        amount: { amount_minor: amount.amount.toString(), currency },
        to: wireTo(to),
        callback_url: callbacks.address("result", reference),
      });
      if (answer.status === 202) return PENDING;
      if (answer.status === 401 || answer.status === 429) return NOT_SENT;
      // Sent before: how that one went is what counts.
      if (read(problem, answer.json)?.error === "duplicate_reference") return PENDING;
      if (answer.status === 400) return failed("refused");
      throw unclear(answer, "a payment");
    },

    async ask(bearer, reference) {
      const answer = await call(`payments/${reference}`, bearer);
      if (read(problem, answer.json)?.error === "payment_not_found") return NOT_FOUND;
      const found = read(payment, answer.json);
      if (answer.status !== 200 || found?.reference !== reference) {
        throw unclear(answer, "a status query");
      }
      return statusOf(found);
    },

    hear(_kind, body) {
      const told = read(payment, body);
      if (told === undefined) throw new CallbackRefused("not a payment");
      return { reference: told.reference, status: statusOf(told) };
    },

    async nameOf(bearer, to) {
      const answer = await call("name-lookups", bearer, wireTo(to));
      if (read(problem, answer.json)?.error === "account_not_found") return undefined;
      const found = read(z.object({ name: z.string().min(1) }), answer.json);
      if (answer.status !== 200 || found === undefined) throw unclear(answer, "a name lookup");
      return found.name;
    },

    statement: { railId: "receipt", reference: "reference", amount: "amount", at: "paid_at" },
  });
}
