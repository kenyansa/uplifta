// What payout-svc sees of a rail (spec §8.4). Every answer is one of three
// kinds (ADR-0005): the money arrived, it certainly did not, or nobody knows
// yet. An adapter that is not sure throws RailUnclear and never guesses.
import type { Rail } from "@uplifta/contracts";
import type { Money } from "@uplifta/money";

/** Where the money goes: a phone number as `+254...`, or a bank account. */
export type Destination = { phone: string } | { account: string; bankCode: string };

export interface PayoutOrder {
  /** Our id of this attempt: a version 4 UUID, because MTN takes no other. Saved before sending. */
  reference: string;
  amount: Money;
  to: Destination;
}

export type FailureCode =
  | "insufficient_float"
  | "account_not_found"
  | "amount_not_allowed"
  | "wrong_destination"
  | "limit_reached"
  | "not_permitted"
  | "expired"
  | "cancelled"
  /** The rail never got the request. */
  | "not_received"
  /** The rail said no, and not why. */
  | "refused";

export interface Paid {
  state: "paid";
  /** The rail's own id of the payment, as on its statement. */
  railId: string;
  /** What was paid, where the rail says so. Compare it with what was ordered. */
  amount?: Money;
  /** Whose account it is, where the rail says so. Personal data: never log it. */
  accountName?: string;
}
/** Certain: no money moved, and none will. Only this allows a new attempt. */
export interface Failed {
  state: "failed";
  code: FailureCode;
}
/** The rail has it, or may have it. */
export interface Pending {
  state: "pending";
}
/** Certain: the rail never looked at it. The same attempt may be sent again later. */
export interface NotSent {
  state: "not_sent";
}
/** The rail will answer with a callback. */
export interface Asked {
  state: "asked";
}

export interface RailLimits {
  perSecond: number;
  /** Requests at the same time. */
  concurrent: number;
  min: Money;
  max: Money;
  /** When to stop waiting for a callback and ask. Null: this rail sends none. */
  callbackWithinS: number | null;
  /** Before this, "never heard of it" may only mean "not yet". */
  notFoundIsFinalAfterS: number;
}

export interface CallbackRequest {
  /** From the address: `/<rail>/:kind/:reference/:secret`. */
  params: { kind: string; reference: string; secret: string };
  /** As it came. */
  body: string;
}

export interface StatementLine {
  railId: string;
  reference: string;
  amount: Money;
  at: Date;
}

export interface PayoutRail {
  readonly rail: Rail;
  /**
   * Who we are to this rail. Another account, or the simulator, has never heard
   * of this one's payments. Its "not found" then means nothing, so an attempt
   * must be asked about from the account that sent it.
   */
  readonly account: string;
  /** Throws RailUnclear when the payment may or may not have been made. */
  submit(order: PayoutOrder): Promise<Paid | Failed | Pending | NotSent>;
  /** Throws RailUnclear when there is no clear answer: ask again later. */
  queryStatus(attempt: {
    reference: string;
    sentAt: Date;
  }): Promise<Paid | Failed | Pending | Asked>;
  /**
   * What a callback says. Throws CallbackRefused if the rail did not send it,
   * and RailUnclear if it is not clear what it means: then ask the rail.
   * Callbacks come twice, late and in any order, so `pending` never undoes
   * an earlier `paid` or `failed`.
   */
  parseCallback(request: CallbackRequest): {
    reference: string;
    status: Paid | Failed | Pending;
  };
  /** Whose account it is; undefined if there is no such account. Not every rail can tell. */
  lookupAccountName?(to: Destination): Promise<string | undefined>;
  /** Reads a whole statement, or throws StatementError: never a part of one. */
  parseStatement(file: string): StatementLine[];
  /** A statement of these lines as the rail writes it, for a sandbox that gives none (D39). */
  writeStatement(lines: readonly StatementLine[]): string;
  /** When a day of its statements starts and ends, by its clocks: `2027-01-15`. */
  statementDay(day: string): [from: Date, to: Date];
  limits(): RailLimits;
}

/** Nobody knows whether the money moved. Never a reason to pay again (§8.3). */
export class RailUnclear extends Error {
  override name = "RailUnclear";
}
/** The rail was not there at all, so it got nothing. */
export class RailUnreachable extends RailUnclear {
  override name = "RailUnreachable";
}
/** A callback that did not come from the rail. */
export class CallbackRefused extends Error {
  override name = "CallbackRefused";
}
export class StatementError extends Error {
  override name = "StatementError";
}
