// What all rails have in common, and above all when an answer is certain
// (spec §8.3, ADR-0005). An adapter only translates its provider's API.
import { PAYOUT_CURRENCY, RAILS, type PayoutCountry, type Rail } from "@uplifta/contracts";
import { compare, type CurrencyCode } from "@uplifta/money";
import type { CallbackBook, CallbackKind } from "./callbacks.ts";
import { fromJson, wholeUnits, type RailHttp, type Session } from "./http.ts";
import {
  parseStatement,
  statementDay,
  writeStatement,
  type StatementColumns,
} from "./statement.ts";
import {
  CallbackRefused,
  RailUnclear,
  RailUnreachable,
  type Asked,
  type Destination,
  type FailureCode,
  type Failed,
  type NotSent,
  type Paid,
  type PayoutOrder,
  type PayoutRail,
  type Pending,
  type RailLimits,
} from "./types.ts";

/** The rail has never heard of it. Whether that is final depends on the attempt's age. */
export interface NotFound {
  state: "not_found";
}

export interface ReadyOrder extends PayoutOrder {
  /** Whole units of the rail's currency: "1300". */
  units: string;
}

export interface Adapter {
  rail: Rail;
  /** See PayoutRail. Without one it is the simulator. */
  account?: string | undefined;
  http: RailHttp;
  session: Session;
  callbacks: CallbackBook;
  limits: RailLimits;
  /** It answers a status query with a callback. */
  asksByCallback?: boolean;
  pay(token: string, order: ReadyOrder): Promise<Paid | Failed | Pending | NotSent>;
  ask(token: string, reference: string): Promise<Paid | Failed | Pending | Asked | NotFound>;
  /** A callback. `reference` is undefined if the address does not name the payment. */
  hear(
    kind: CallbackKind,
    body: unknown,
    reference: string | undefined,
  ): { reference: string; status: Paid | Failed | Pending | NotFound };
  nameOf?: (token: string, to: Destination) => Promise<string | undefined>;
  statement: StatementColumns;
}

export const failed = (code: FailureCode): Failed => ({ state: "failed", code });
export const PENDING: Pending = { state: "pending" };
export const NOT_SENT: NotSent = { state: "not_sent" };
export const NOT_FOUND: NotFound = { state: "not_found" };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Country code, and how long the number after it is. */
const PHONES: Record<PayoutCountry, RegExp> = {
  KE: /^\+254\d{9}$/,
  UG: /^\+256\d{9}$/,
  TZ: /^\+255\d{9}$/,
  MW: /^\+265\d{9}$/,
  BW: /^\+267\d{8}$/,
};

export const currencyOf = (rail: Rail): CurrencyCode => PAYOUT_CURRENCY[RAILS[rail].country];

/** The number without its plus, and without its country code. */
export const digits = (phone: string) => phone.slice(1);
export const national = (phone: string) => phone.slice(4);

export function phoneOf(to: Destination): string {
  if (!("phone" in to)) throw new TypeError("this rail pays to phone numbers");
  return to.phone;
}

function fits(rail: Rail, to: Destination): boolean {
  const { country, pays } = RAILS[rail];
  return "phone" in to
    ? pays === "phone" && PHONES[country].test(to.phone)
    : pays === "account" && /^[0-9A-Z]{5,34}$/.test(to.account) && to.bankCode !== "";
}

export function createRail(adapter: Adapter): PayoutRail {
  const { rail, http, session, callbacks, limits, nameOf } = adapter;
  const currency = currencyOf(rail);
  // A request of ours that is still under way must not be taken for lost.
  if (limits.notFoundIsFinalAfterS * 1000 < 2 * http.timeoutMs) {
    throw new Error(`${rail}: "not found" would be final while a request can still arrive`);
  }
  const settled = (status: NotFound | Paid | Failed | Pending) =>
    status.state === "not_found" ? failed("not_received") : status;

  return {
    rail,
    account: adapter.account ?? "simulator",
    limits: () => limits,

    async submit(order) {
      // Checked before anything is sent, so a no here is certain.
      if (!UUID_V4.test(order.reference)) throw new TypeError("a reference is a version 4 UUID");
      const units = order.amount.currency === currency ? wholeUnits(order.amount) : undefined;
      if (
        units === undefined ||
        compare(order.amount, limits.min) < 0 ||
        compare(order.amount, limits.max) > 0
      ) {
        return failed("amount_not_allowed");
      }
      if (!fits(rail, order.to)) return failed("wrong_destination");

      let token: string;
      try {
        token = await session.token();
      } catch (error) {
        // We could not even sign in: the payment never left.
        if (error instanceof RailUnclear) return NOT_SENT;
        throw error;
      }
      try {
        return await adapter.pay(token, { ...order, units });
      } catch (error) {
        if (error instanceof RailUnreachable) return NOT_SENT;
        throw error;
      }
    },

    async queryStatus({ reference, sentAt }) {
      const old = Date.now() - sentAt.getTime() >= limits.notFoundIsFinalAfterS * 1000;
      // Its "not found" will come as a callback, which does not know the
      // attempt's age. So it is only asked once that answer would be final.
      if (adapter.asksByCallback === true && !old) return PENDING;
      const status = await adapter.ask(await session.token(), reference);
      if (status.state === "asked") return status;
      return status.state === "not_found" && !old ? PENDING : settled(status);
    },

    parseCallback({ params, body }) {
      const kind = callbacks.check(params);
      const json = fromJson(body);
      const named = UUID_V4.test(params.reference) ? params.reference : undefined;
      const heard = adapter.hear(kind, json, named);
      if (named !== undefined && heard.reference !== named) {
        throw new CallbackRefused("about another payment than its address");
      }
      return { reference: heard.reference, status: settled(heard.status) };
    },

    ...(nameOf === undefined
      ? {}
      : {
          async lookupAccountName(to: Destination) {
            if (!fits(rail, to)) return undefined;
            return nameOf(await session.token(), to);
          },
        }),

    parseStatement: (file) => parseStatement(file, rail, currency, adapter.statement),
    writeStatement: (lines) => writeStatement(lines, adapter.statement),
    statementDay: (day) => statementDay(day, adapter.statement),
  };
}
