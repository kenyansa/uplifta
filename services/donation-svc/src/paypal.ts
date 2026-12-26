// PayPal (Orders v2, Payments v2, Vault v3, Disputes v1). Facts about its
// sandbox are in docs/sandboxes.md.
//
// How a gift maps to PayPal: one order per donation, holding our donation id
// as custom_id and invoice_id. PayPal takes the money for an order once, and
// refuses a second payment with the same invoice_id, so repeating `confirm`
// after an unknown outcome cannot charge twice.
import { randomUUID } from "node:crypto";
import { isUuidV7 } from "@uplifta/contracts";
import { isCurrencyCode, money, parse, toDecimalString, type Money } from "@uplifta/money";
import { z } from "zod";
import {
  GatewayRefusal,
  GatewayUnclear,
  WebhookRefused,
  type Confirmation,
  type GatewayDispute,
  type PaymentGateway,
  type PaymentStatus,
} from "./gateway.ts";

export const SANDBOX = "https://api-m.sandbox.paypal.com";

export interface PayPalOptions {
  clientId: string;
  clientSecret: string;
  /** Which webhook deliveries must be signed for. Without it all are refused. */
  webhookId: string | undefined;
  baseUrl?: string;
  timeoutMs?: number;
}

const amount = z
  .object({ currency_code: z.string(), value: z.string() })
  .transform(({ currency_code, value }, ctx): Money => {
    if (isCurrencyCode(currency_code)) {
      try {
        return parse(value, currency_code);
      } catch {
        // Below: the same answer as for a currency we do not know.
      }
    }
    ctx.issues.push({ code: "custom", message: "not an amount we can hold", input: value });
    return z.NEVER;
  });

const capture = z.object({
  id: z.string(),
  status: z.string(),
  amount,
  seller_receivable_breakdown: z.object({ paypal_fee: amount.optional() }).optional(),
  processor_response: z.object({ response_code: z.string().optional() }).optional(),
});
const refund = z.object({
  id: z.string(),
  status: z.string(),
  amount,
  invoice_id: z.string().optional(),
  seller_payable_breakdown: z.object({ paypal_fee: amount.optional() }).optional(),
});
const order = z.object({
  id: z.string(),
  status: z.string().optional(),
  payment_source: z
    .object({
      card: z
        .object({
          name: z.string().optional(),
          brand: z.string().optional(),
          last_digits: z.string().optional(),
          expiry: z.string().optional(),
          bin_details: z.object({ bin: z.string().optional() }).optional(),
          attributes: z
            .object({ vault: z.object({ id: z.string().optional() }).optional() })
            .optional(),
          authentication_result: z
            .object({
              liability_shift: z.string().optional(),
              three_d_secure: z.object({ enrollment_status: z.string().optional() }).optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  purchase_units: z
    .array(
      z.object({
        payments: z
          .object({ captures: z.array(capture).optional(), refunds: z.array(refund).optional() })
          .optional(),
      }),
    )
    .default([]),
});
const dispute = z.object({
  dispute_id: z.string(),
  status: z.string(),
  dispute_amount: amount,
  disputed_transactions: z.array(z.object({ seller_transaction_id: z.string().optional() })),
  dispute_outcome: z.object({ outcome_code: z.string().optional() }).optional(),
});
const disputeList = z.object({ items: z.array(z.object({ dispute_id: z.string() })).default([]) });
const webhook = z.object({
  event_type: z.string(),
  resource: z.object({ custom_id: z.string().optional(), dispute_id: z.string().optional() }),
});
const refusal = z.object({
  name: z.string().optional(),
  details: z.array(z.object({ issue: z.string() })).optional(),
});

const PAYMENT_STATES: Record<string, "paid" | "failed" | "pending"> = {
  COMPLETED: "paid",
  PARTIALLY_REFUNDED: "paid",
  REFUNDED: "paid",
  DECLINED: "failed",
  FAILED: "failed",
  PENDING: "pending",
};
const REFUND_STATES: Record<string, "completed" | "failed" | "pending"> = {
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "failed",
  PENDING: "pending",
};
const DISPUTE_OUTCOMES: Record<string, "won" | "lost"> = {
  RESOLVED_SELLER_FAVOUR: "won",
  // PayPal paid the donor itself.
  RESOLVED_WITH_PAYOUT: "won",
  CANCELED_BY_BUYER: "won",
  DENIED: "won",
  RESOLVED_BUYER_FAVOUR: "lost",
  ACCEPTED: "lost",
};

/** PayPal's `INSTRUMENT_DECLINED` as our `instrument_declined`. */
const codeOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .slice(0, 60);

/**
 * PayPal gives no id for a card, so this is ours (D21): the first six digits,
 * the last four and the expiry date. Only its keyed hash is ever kept.
 */
const instrumentOf = (card: {
  last_digits?: string | undefined;
  expiry?: string | undefined;
  bin_details?: { bin?: string | undefined } | undefined;
}) =>
  [
    "card",
    (card.bin_details?.bin ?? "").slice(0, 6),
    card.last_digits ?? "",
    card.expiry ?? "",
  ].join(":");

/** A state PayPal has added since: nobody may guess what it means for the money. */
function known<T>(states: Record<string, T>, state: string, what: string): T {
  const found = states[state];
  if (found === undefined) throw new GatewayUnclear(`PayPal says a ${what} is ${codeOf(state)}`);
  return found;
}

/**
 * Whether PayPal's advice is to take the money after 3-D Secure. "NO" is fine
 * only where the bank does not offer it (enrolment N, U or B); otherwise the
 * donor was asked and did not prove who they are.
 */
export function mayCharge(result: {
  liability_shift?: string | undefined;
  three_d_secure?: { enrollment_status?: string | undefined } | undefined;
}): boolean {
  const { liability_shift: shift = "UNKNOWN", three_d_secure: tds } = result;
  if (shift === "YES" || shift === "POSSIBLE") return true;
  return shift === "NO" && ["N", "U", "B"].includes(tds?.enrollment_status ?? "");
}

export function payPal(options: PayPalOptions): PaymentGateway {
  const { clientId, clientSecret, webhookId } = options;
  const baseUrl = options.baseUrl ?? SANDBOX;
  const { protocol, hostname } = new URL(baseUrl);
  const local = protocol === "http:" && hostname === "127.0.0.1";
  if (!local && baseUrl !== SANDBOX) {
    throw new Error("Uplifta talks to PayPal's sandbox only");
  }
  const timeoutMs = options.timeoutMs ?? 12_000;

  async function send(path: string, init: RequestInit): Promise<{ status: number; text: string }> {
    try {
      const response = await fetch(baseUrl + path, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      throw new GatewayUnclear("PayPal did not answer", { cause: error });
    }
  }

  let session: { token: string; until: number } | undefined;
  async function accessToken(): Promise<string> {
    if (session !== undefined && session.until > Date.now()) return session.token;
    const { status, text } = await send("/v1/oauth2/token", {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    // The answer may quote what was sent: keep it out of the error.
    if (status !== 200) throw new GatewayUnclear(`PayPal sign-in failed: HTTP ${String(status)}`);
    const { access_token, expires_in } = z
      .object({ access_token: z.string(), expires_in: z.number() })
      .parse(JSON.parse(text));
    session = { token: access_token, until: Date.now() + (expires_in - 60) * 1000 };
    return access_token;
  }

  /**
   * One call. PayPal now and then answers a good request with a 500, so those
   * are repeated, under the same request id. Throws `GatewayRefusal` for a
   * clear no and `GatewayUnclear` for everything else.
   */
  async function call<T>(
    schema: z.ZodType<T>,
    method: string,
    path: string,
    body?: string,
    requestId: string = randomUUID(),
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const token = await accessToken();
      const { status, text } = await send(path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "paypal-request-id": requestId,
          prefer: "return=representation",
        },
        ...(body === undefined ? {} : { body }),
      });
      if (status >= 200 && status < 300) {
        const parsed = schema.safeParse(text === "" ? undefined : JSON.parse(text));
        if (parsed.success) return parsed.data;
        const where = parsed.error.issues.map((issue) => issue.path.join("."));
        throw new GatewayUnclear(`PayPal's answer was not as expected at ${where.join(", ")}`);
      }
      if (status === 401) session = undefined;
      if ((status === 401 || status >= 500) && attempt < 3) continue;
      if (status === 401 || status === 408 || status === 429 || status >= 500) {
        throw new GatewayUnclear(`PayPal answered HTTP ${String(status)}`);
      }
      let why: z.infer<typeof refusal> = {};
      try {
        why = refusal.parse(JSON.parse(text));
      } catch {
        // The status has to do.
      }
      throw new GatewayRefusal(
        codeOf(why.details?.[0]?.issue ?? why.name ?? `http_${String(status)}`),
      );
    }
  }

  const orderPath = (reference: string) => `/v2/checkout/orders/${encodeURIComponent(reference)}`;
  const getOrder = (reference: string) => call(order, "GET", orderPath(reference));

  return {
    name: "paypal",
    method: "card",
    can: { monthly: true },
    refundsByWebhook: false,
    refundable: () => true,
    // It takes about ten seconds in the sandbox.
    askAfterS: 8,

    async createIntent({ donationId, amount: gift, saveCard, verifyCard }) {
      const body = JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [
          {
            custom_id: donationId,
            invoice_id: donationId,
            description: "Gift to Uplifta",
            amount: { currency_code: gift.currency, value: toDecimalString(gift) },
          },
        ],
        payment_source: {
          card: {
            attributes: {
              verification: { method: verifyCard ? "SCA_ALWAYS" : "SCA_WHEN_REQUIRED" },
              ...(saveCard ? { vault: { store_in_vault: "ON_SUCCESS" } } : {}),
            },
            ...(saveCard
              ? {
                  stored_credential: {
                    payment_initiator: "CUSTOMER",
                    payment_type: "RECURRING",
                    usage: "FIRST",
                  },
                }
              : {}),
          },
        },
      });
      const { id } = await call(order, "POST", "/v2/checkout/orders", body, donationId);
      return { reference: id };
    },

    async confirm({ donationId, reference, savedCard, screen }): Promise<Confirmation> {
      if (reference === undefined) throw new Error(`donation ${donationId} has no PayPal order`);
      if (savedCard === undefined) {
        const { status, payment_source } = await getOrder(reference);
        // Taken by an earlier try whose answer was lost.
        if (status === "COMPLETED") return { outcome: "accepted" };
        const result = payment_source?.card?.authentication_result;
        if (result !== undefined && !mayCharge(result)) {
          return { outcome: "not_ready", code: "authentication_failed", declined: true };
        }
        // PayPal takes the money even while its 3-D Secure question is still
        // open, so whoever holds a stolen card could skip it by coming here
        // at once. Without a result, only APPROVED means nothing was asked.
        if (result === undefined && status !== "APPROVED") {
          return { outcome: "not_ready", code: "not_approved" };
        }
        const card = payment_source?.card ?? {};
        const stop = await screen({ instrument: instrumentOf(card), name: card.name });
        if (stop !== undefined) return stop;
      }
      const body =
        savedCard === undefined
          ? undefined
          : JSON.stringify({
              payment_source: {
                card: {
                  vault_id: savedCard,
                  stored_credential: {
                    payment_initiator: "MERCHANT",
                    payment_type: "RECURRING",
                    usage: "SUBSEQUENT",
                  },
                },
              },
            });
      try {
        await call(z.unknown(), "POST", `${orderPath(reference)}/capture`, body);
        return { outcome: "accepted" };
      } catch (error) {
        if (!(error instanceof GatewayRefusal)) throw error;
        const { code } = error;
        // An earlier try went through, or still is.
        if (code === "order_already_captured" || code === "order_capture_in_progress") {
          return { outcome: "accepted" };
        }
        if (code === "duplicate_invoice_id") {
          throw new GatewayUnclear("PayPal has a payment for this gift under another order");
        }
        return {
          outcome: savedCard === undefined ? "not_ready" : "refused",
          code,
          declined: code !== "order_not_approved",
        };
      }
    },

    async fetchStatus(reference): Promise<PaymentStatus> {
      const { payment_source, purchase_units } = await getOrder(reference);
      const payments = purchase_units[0]?.payments;
      const taken = payments?.captures?.[0];
      const card = payment_source?.card;
      return {
        payment: taken && {
          reference: taken.id,
          state: known(PAYMENT_STATES, taken.status, "payment"),
          amount: taken.amount,
          fee: taken.seller_receivable_breakdown?.paypal_fee,
          receipt: undefined,
          failureCode: `processor_${codeOf(taken.processor_response?.response_code ?? "unknown")}`,
        },
        refunds: (payments?.refunds ?? []).map((back) => ({
          reference: back.id,
          refundId: back.invoice_id,
          state: known(REFUND_STATES, back.status, "refund"),
          amount: back.amount,
          feeReturned: back.seller_payable_breakdown?.paypal_fee ?? money(0n, back.amount.currency),
        })),
        card:
          card?.last_digits === undefined
            ? undefined
            : {
                brand: card.brand ?? "UNKNOWN",
                last4: card.last_digits,
                token: card.attributes?.vault?.id,
              },
      };
    },

    async refund({ refundId, paymentReference, amount: back }) {
      const path = `/v2/payments/captures/${encodeURIComponent(paymentReference)}/refund`;
      const body = JSON.stringify({
        invoice_id: refundId,
        amount: { currency_code: back.currency, value: toDecimalString(back) },
      });
      await call(z.unknown(), "POST", path, body, refundId);
    },

    async fetchDispute(reference): Promise<GatewayDispute> {
      const found = await call(
        dispute,
        "GET",
        `/v1/customer/disputes/${encodeURIComponent(reference)}`,
      );
      const payment = found.disputed_transactions[0]?.seller_transaction_id;
      if (payment === undefined) throw new GatewayUnclear("PayPal's dispute names no payment");
      return {
        reference: found.dispute_id,
        paymentReference: payment,
        amount: found.dispute_amount,
        state:
          found.status === "RESOLVED"
            ? known(DISPUTE_OUTCOMES, found.dispute_outcome?.outcome_code ?? "NONE", "dispute")
            : "open",
      };
    },

    async recentDisputes(since) {
      const query = new URLSearchParams({
        update_time_after: since.toISOString(),
        page_size: "50",
      });
      const { items } = await call(disputeList, "GET", `/v1/customer/disputes?${query.toString()}`);
      return items.map((item) => item.dispute_id);
    },

    async forgetCard(token) {
      // PayPal answers a second deletion like the first.
      await call(z.unknown(), "DELETE", `/v3/vault/payment-tokens/${encodeURIComponent(token)}`);
    },

    async parseWebhook({ headers, body }) {
      if (webhookId === undefined) throw new WebhookRefused("PAYPAL_WEBHOOK_ID is not set");
      const signed = Object.entries({
        auth_algo: "paypal-auth-algo",
        cert_url: "paypal-cert-url",
        transmission_id: "paypal-transmission-id",
        transmission_sig: "paypal-transmission-sig",
        transmission_time: "paypal-transmission-time",
      }).map(([field, name]) => [field, headers[name]] as const);
      const text = body.toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new WebhookRefused("not JSON");
      }
      if (signed.some(([, value]) => typeof value !== "string")) {
        throw new WebhookRefused("not signed");
      }
      // The signature covers PayPal's exact bytes, so they go back unchanged,
      // not parsed and written out again.
      const fields = JSON.stringify({ ...Object.fromEntries(signed), webhook_id: webhookId });
      let verdict: { verification_status: string };
      try {
        verdict = await call(
          z.object({ verification_status: z.string() }),
          "POST",
          "/v1/notifications/verify-webhook-signature",
          `${fields.slice(0, -1)},"webhook_event":${text}}`,
        );
      } catch (error) {
        if (error instanceof GatewayRefusal) throw new WebhookRefused(error.code);
        throw error;
      }
      if (verdict.verification_status !== "SUCCESS") throw new WebhookRefused("bad signature");

      const event = webhook.safeParse(parsed);
      if (!event.success) return undefined;
      const { event_type, resource } = event.data;
      if (event_type.startsWith("CUSTOMER.DISPUTE.") && resource.dispute_id !== undefined) {
        return { about: "dispute", reference: resource.dispute_id };
      }
      // A payment or refund carries the custom_id of its order.
      if (event_type.startsWith("PAYMENT.CAPTURE.") && isUuidV7(resource.custom_id ?? "")) {
        return { about: "donation", donationId: resource.custom_id ?? "" };
      }
      return undefined;
    },
  };
}
