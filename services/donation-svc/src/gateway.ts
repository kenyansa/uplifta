// What a payment provider must do for us (spec §6.2): PayPal for cards,
// Daraja for M-Pesa.
import type { IncomingHttpHeaders } from "node:http";
import type { Money } from "@uplifta/money";

export type GatewayName = "paypal" | "daraja";

/** `reference` is the gateway's id for the thing, in every type here. */
export interface Payment {
  reference: string;
  state: "pending" | "paid" | "failed";
  /** Undefined where the gateway does not say; it is then what we asked for. */
  amount: Money | undefined;
  /** Known once it is paid. */
  fee: Money | undefined;
  /** What the gateway gave the donor as proof, if it is not `reference`. */
  receipt: string | undefined;
  failureCode: string | undefined;
}

export interface GatewayRefund {
  reference: string;
  /** Our refund's id, when we asked for it. */
  refundId: string | undefined;
  state: "pending" | "completed" | "failed";
  /** Undefined where the gateway does not say; it is then what we asked for. */
  amount: Money | undefined;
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
 * - accepted: the payment was made, or may have been: ask `fetchStatus`. With
 *   the reference to ask by, if there was none before.
 * - not_ready: no money moved, and the donor can still go on, for instance
 *   with another card.
 * - refused: no money moved, and none will.
 */
export type Confirmation =
  | { outcome: "accepted"; reference?: string }
  | {
      outcome: "not_ready" | "refused";
      code: string;
      /** The bank said no to this card. Many of those mean stolen cards (§6.3). */
      declined?: boolean;
    };

/** Who is about to pay, as far as the gateway tells us. Never stored or logged. */
export interface Payer {
  /** One card or phone, always written the same way. */
  instrument: string;
  /** As the donor typed it beside the card. */
  name?: string | undefined;
}

/**
 * What a webhook is about. It says where to look; `fetchStatus` says what is
 * true. Only where the webhook knows more than `fetchStatus` can tell does it
 * bring the status itself.
 */
export type Notice =
  | { about: "donation"; donationId: string; told?: { reference: string; status: PaymentStatus } }
  | { about: "dispute"; reference: string }
  /** A refund that `fetchStatus` knows nothing about. `code`: the gateway's own. */
  | { about: "refund"; refundId: string; refund: GatewayRefund; code: string };

export interface PaymentGateway {
  readonly name: GatewayName;
  readonly method: "card" | "mpesa";
  readonly can: { monthly: boolean };
  /** `fetchStatus` knows nothing of refunds: only a webhook tells how one ended. */
  readonly refundsByWebhook: boolean;
  /** How long to wait for the webhook before asking ourselves. */
  readonly askAfterS: number;
  /**
   * Prepares a payment. No money moves. Repeating it gives the same one. No
   * reference: the gateway hears of the gift only when it is confirmed.
   */
  createIntent(gift: {
    donationId: string;
    amount: Money;
    /** Keep the card for charging it every month. */
    saveCard: boolean;
    /** Have the bank check that it is the card's owner, whatever the amount. */
    verifyCard: boolean;
  }): Promise<{ reference: string | undefined }>;
  /** Takes the money: from the card the donor has just entered, a saved one, or a phone. */
  confirm(gift: {
    donationId: string;
    amount: Money;
    reference: string | undefined;
    savedCard?: string | undefined;
    /** As the donor typed it. Passed on and never stored. */
    phone?: string | undefined;
    /**
     * Called when it is known who pays, and before any money moves. What it
     * returns is the answer; undefined means go on. Not for saved cards.
     */
    screen: (payer: Payer) => Promise<Confirmation | undefined>;
  }): Promise<Confirmation>;
  fetchStatus(reference: string): Promise<PaymentStatus>;
  /** Whether this paid gift can go back from here at all. */
  refundable(payment: { receipt: string | null }): boolean;
  /** Gives the money back. Repeating it with one refundId gives it back once. */
  refund(refund: {
    refundId: string;
    paymentReference: string;
    receipt: string | null;
    amount: Money;
  }): Promise<void>;
  fetchDispute(reference: string): Promise<GatewayDispute>;
  /** Disputes that changed since then, to find those whose webhook was lost. */
  recentDisputes(since: Date): Promise<string[]>;
  forgetCard(token: string): Promise<void>;
  /** Checks that it is the gateway's own, and throws `WebhookRefused` if not. Undefined: not for us. */
  parseWebhook(webhook: {
    headers: IncomingHttpHeaders;
    /** The variable parts of the address it was sent to. */
    params: Readonly<Record<string, string>>;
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
