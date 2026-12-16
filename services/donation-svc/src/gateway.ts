// What a payment provider must do for us (spec §6.2). PayPal is the first;
// M-Pesa follows.
import type { IncomingHttpHeaders } from "node:http";
import type { Money } from "@uplifta/money";

export type GatewayName = "paypal" | "daraja";

/** `reference` is the gateway's id for the thing, in every type here. */
export interface Payment {
  reference: string;
  state: "pending" | "paid" | "failed";
  amount: Money;
  /** Known once it is paid. */
  fee: Money | undefined;
  failureCode: string | undefined;
}

export interface GatewayRefund {
  reference: string;
  /** Our refund's id, when we asked for it. */
  refundId: string | undefined;
  state: "pending" | "completed" | "failed";
  amount: Money;
  feeReturned: Money;
}

export interface Card {
  brand: string;
  last4: string;
  /** For charging it again, when the donor asked for that. */
  token: string | undefined;
}

/** All the gateway knows about one gift. */
export interface PaymentStatus {
  /** Undefined: no money has moved. */
  payment: Payment | undefined;
  refunds: GatewayRefund[];
  card: Card | undefined;
}

export interface GatewayDispute {
  reference: string;
  paymentReference: string;
  state: "open" | "won" | "lost";
  amount: Money;
}

/**
 * - accepted: the payment was made, or may have been: ask `fetchStatus`.
 * - not_ready: no money moved, and the donor can still go on, for instance
 *   with another card.
 * - refused: no money moved, and none will.
 */
export type Confirmation =
  { outcome: "accepted" } | { outcome: "not_ready" | "refused"; code: string };

/** What a webhook is about. It says where to look; `fetchStatus` says what is true. */
export type Notice =
  { about: "donation"; donationId: string } | { about: "dispute"; reference: string };

export interface PaymentGateway {
  readonly name: GatewayName;
  /** Prepares a payment. No money moves. Repeating it gives the same one. */
  createIntent(gift: {
    donationId: string;
    amount: Money;
    /** Keep the card for charging it every month. */
    saveCard: boolean;
  }): Promise<{ reference: string }>;
  /** Takes the money: from the card the donor has just entered, or a saved one. */
  confirm(gift: { reference: string; savedCard?: string }): Promise<Confirmation>;
  fetchStatus(reference: string): Promise<PaymentStatus>;
  /** Gives the money back. Repeating it with one refundId gives it back once. */
  refund(refund: { refundId: string; paymentReference: string; amount: Money }): Promise<void>;
  fetchDispute(reference: string): Promise<GatewayDispute>;
  /** Disputes that changed since then, to find those whose webhook was lost. */
  recentDisputes(since: Date): Promise<string[]>;
  forgetCard(token: string): Promise<void>;
  /** Checks that it is the gateway's own, and throws `WebhookRefused` if not. Undefined: not for us. */
  parseWebhook(webhook: {
    headers: IncomingHttpHeaders;
    body: Buffer;
  }): Promise<Notice | undefined>;
}

/** The gateway said no. Nothing was done. */
export class GatewayRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`the gateway refused: ${code}`);
    this.name = "GatewayRefusal";
    this.code = code;
  }
}

/** No answer, or a broken one: what was asked may or may not have been done. */
export class GatewayUnclear extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GatewayUnclear";
  }
}

export class WebhookRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookRefused";
  }
}
