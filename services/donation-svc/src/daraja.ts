// Safaricom's Daraja: M-Pesa Express, also called STK push. Facts about its
// sandbox are in docs/sandboxes.md.
//
// How a gift maps to it: `confirm` makes the donor's phone ask for their PIN.
// Three things differ from a card gateway:
// - A repeated request asks the donor again, and they may pay twice. There is
//   no reference of ours to prevent it. So a request whose answer was lost is
//   never repeated; its callback, which names our gift, still settles it.
// - Callbacks are not signed. Each gift has a callback address of its own
//   with a secret in it, which only Safaricom is given.
// - The callback knows more than the status query, which tells neither amount
//   nor receipt. So the callback decides, and the query is for when none came.
//
// How a refund maps to it: M-Pesa reverses the whole payment, by its receipt.
// - It takes no reference of ours, and a status query goes on saying that the
//   payment is completed. But it never reverses one payment twice: the second
//   time it says so. So a refund whose end is unknown is simply asked for
//   again, until a callback says that the money is back.
// - A "no" to a repeated request says nothing about the first. Only the few
//   answers that M-Pesa cannot give to a reversed payment mean it failed.
import { createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import { isUuidV7 } from "@uplifta/contracts";
import { darajaSecurityCredential } from "@uplifta/rails";
import { money, parse, toDecimalString, type Money } from "@uplifta/money";
import { z } from "zod";
import {
  GatewayRefusal,
  GatewayUnclear,
  WebhookRefused,
  type Confirmation,
  type GatewayRefund,
  type Notice,
  type Payment,
  type PaymentGateway,
  type PaymentStatus,
} from "./gateway.ts";

export const SANDBOX = "https://sandbox.safaricom.co.ke";
/**
 * Safaricom's own test number, and the only one we ever send a prompt to: any
 * other may belong to somebody, and developers report that the sandbox
 * reaches real phones.
 */
export const TEST_PHONE = "254708374149";
/** Nobody can receive here. Gifts then settle by the status query alone. */
const NO_CALLBACKS = "https://callback.invalid";

export interface DarajaOptions {
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  /** Our public HTTPS address (`npm run tunnel`). */
  callbackBaseUrl: string | undefined;
  /** Who may take payments back. Without one there are no refunds. */
  initiator: { name: string; password: string } | undefined;
  baseUrl?: string;
  timeoutMs?: number;
}

const code = z.union([z.string(), z.number()]).transform(String);
const accepted = z.object({
  MerchantRequestID: z.string(),
  CheckoutRequestID: z.string(),
  ResponseCode: code,
});
const queried = z.object({ MerchantRequestID: z.string(), ResultCode: code });
const callback = z.object({
  Body: z.object({
    stkCallback: z.object({
      MerchantRequestID: z.string(),
      CheckoutRequestID: z.string(),
      ResultCode: code,
      CallbackMetadata: z
        // Some items come without a value, such as `Balance`.
        .object({ Item: z.array(z.object({ Name: z.string(), Value: z.unknown().optional() })) })
        .optional(),
    }),
  }),
});
const reversed = z.object({
  Result: z.object({
    ResultCode: code,
    TransactionID: z.string().optional(),
    ResultParameters: z
      .object({
        ResultParameter: z.array(z.object({ Key: z.string(), Value: z.unknown().optional() })),
      })
      .optional(),
  }),
});
const refusal = z.object({ errorCode: z.string() });

const PAID = "0";
const STILL_WAITING = "4999";
/** Results that mean for certain that no money moved, and ours for them. */
const FAILURES: Record<string, string> = {
  "1": "insufficient_funds",
  "2": "below_minimum",
  "3": "above_maximum",
  "4": "daily_limit_reached",
  "8": "account_limit_reached",
  "17": "repeated_too_soon",
  "1019": "expired",
  "1025": "prompt_not_sent",
  "1032": "canceled_by_donor",
  "1037": "phone_unreachable",
  "2001": "wrong_pin",
  "2028": "not_permitted",
  "8006": "mpesa_locked",
  SFC_IC0003: "not_permitted",
};
const ALREADY_REVERSED = "R000001";
/** There is no such payment, or it is one that cannot be reversed. */
const NOT_REVERSIBLE = ["R000002", "2012"];
/** Answers to a push that say for certain that no prompt was sent. */
const NOT_SENT = /^(400|401|404|405)\.|^500\.001\.1001$|^500\.003\.03$/;

/** M-Pesa takes whole shillings. Undefined: the amount is not one. */
export const wholeShillings = (amount: Money): string | undefined =>
  amount.currency === "KES" ? /^(\d+)\.00$/.exec(toDecimalString(amount))?.[1] : undefined;

/** 0708 374 149, +254708374149 and 254708374149 are one number. */
const normalPhone = (typed: string) =>
  typed.replace(/[\s()+-]/g, "").replace(/^0(?=\d{9}$)/, "254");

/** Kenyan time, YYYYMMDDHHmmss, as the password needs it. */
const timestamp = () =>
  new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace(/\D/g, "").slice(0, 14);

export function daraja(options: DarajaOptions): PaymentGateway {
  const { consumerKey, consumerSecret, shortcode, passkey } = options;
  const baseUrl = options.baseUrl ?? SANDBOX;
  const { protocol, hostname } = new URL(baseUrl);
  const local = protocol === "http:" && hostname === "127.0.0.1";
  if (!local && baseUrl !== SANDBOX) {
    throw new Error("Uplifta talks to Safaricom's sandbox only");
  }
  const timeoutMs = options.timeoutMs ?? 12_000;
  const callbackBaseUrl = options.callbackBaseUrl ?? NO_CALLBACKS;

  const derive = (use: string) =>
    createHmac("sha256", consumerSecret).update(`uplifta daraja ${use}`).digest();
  const callbackKey = derive("callback address");
  const referenceKey = derive("reference");
  const nonceKey = derive("reference nonce");
  const refundKey = derive("refund callback address");
  const secretOf = (id: string, key = callbackKey) =>
    `cbs_${createHmac("sha256", key).update(id).digest("hex")}`;
  const isSecret = (given: string, expected: string) => {
    const [a, b] = [Buffer.from(given), Buffer.from(expected)];
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const credential =
    options.initiator === undefined
      ? undefined
      : darajaSecurityCredential(options.initiator.password);

  // Safaricom's CheckoutRequestID ends with the donor's phone number, and we
  // need it to ask how a payment stands. So what leaves this file, to be
  // stored, is encrypted. The same id always gives the same text, so that it
  // can be compared: the nonce comes from the id itself.
  const seal = (id: string) => {
    const nonce = createHmac("sha256", nonceKey).update(id).digest().subarray(0, 12);
    const cipher = createCipheriv("aes-256-gcm", referenceKey, nonce);
    const sealed = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url");
  };
  const open = (reference: string) => {
    try {
      const bytes = Buffer.from(reference, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", referenceKey, bytes.subarray(0, 12), {
        authTagLength: 16,
      });
      decipher.setAuthTag(bytes.subarray(12, 28));
      return decipher.update(bytes.subarray(28), undefined, "utf8") + decipher.final("utf8");
    } catch (error) {
      throw new GatewayUnclear("the reference was made with other Daraja keys", { cause: error });
    }
  };

  async function send(path: string, init: RequestInit): Promise<{ status: number; text: string }> {
    try {
      const response = await fetch(baseUrl + path, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      throw new GatewayUnclear("Daraja did not answer", { cause: error });
    }
  }

  function read<T>(schema: z.ZodType<T>, text: string): T | undefined {
    try {
      return schema.safeParse(JSON.parse(text)).data;
    } catch {
      return undefined;
    }
  }

  let session: { token: string; until: number } | undefined;
  async function accessToken(): Promise<string> {
    if (session !== undefined && session.until > Date.now()) return session.token;
    const { status, text } = await send("/oauth/v1/generate?grant_type=client_credentials", {
      headers: {
        authorization: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`,
      },
    });
    const answer = read(
      z.object({ access_token: z.string(), expires_in: z.coerce.number() }),
      text,
    );
    // The answer may quote what was sent: keep it out of the error.
    if (status !== 200 || answer === undefined) {
      throw new GatewayUnclear(`Daraja sign-in failed: HTTP ${String(status)}`);
    }
    session = {
      token: answer.access_token,
      until: Date.now() + (answer.expires_in - 60) * 1000,
    };
    return answer.access_token;
  }

  async function post(path: string, token: string, body: object) {
    const answer = await send(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const errorCode = read(refusal, answer.text)?.errorCode;
    if (answer.status === 401 || errorCode === "404.001.03") session = undefined;
    return { ...answer, errorCode };
  }

  /** What every request about a prompt proves itself with. */
  const prompting = () => {
    const time = timestamp();
    return {
      BusinessShortCode: shortcode,
      Password: Buffer.from(shortcode + passkey + time).toString("base64"),
      Timestamp: time,
    };
  };

  const statusOf = (payment: Payment): PaymentStatus => ({
    payment,
    refunds: [],
    card: undefined,
  });
  const unpaid = {
    amount: undefined,
    fee: undefined,
    receipt: undefined,
    failureCode: undefined,
  };
  /** Daraja reports no fee. What Safaricom charges shows on its statement. */
  const noFee = money(0n, "KES");

  /** How the reversal that we asked for with this address went. */
  function refundNotice(refundId: string, text: string): Notice {
    const result = read(reversed, text)?.Result;
    if (result === undefined) throw new WebhookRefused("not a reversal's result");
    const { ResultCode, TransactionID = "" } = result;
    const tell = (refund: Pick<GatewayRefund, "state"> & Partial<GatewayRefund>): Notice => ({
      about: "refund",
      refundId,
      code: ResultCode.slice(0, 20),
      refund: { reference: refundId, refundId, amount: undefined, feeReturned: noFee, ...refund },
    });
    // The id it comes with then belongs to nothing.
    if (ResultCode === ALREADY_REVERSED) return tell({ state: "completed" });
    if (NOT_REVERSIBLE.includes(ResultCode)) return tell({ state: "failed" });
    if (ResultCode !== "0") return tell({ state: "pending" });
    const amount = result.ResultParameters?.ResultParameter.find(({ Key }) => Key === "Amount");
    if (TransactionID === "" || !["number", "string"].includes(typeof amount?.Value)) {
      throw new WebhookRefused("reversed, but without an amount or receipt");
    }
    try {
      return tell({
        state: "completed",
        reference: TransactionID,
        amount: parse(String(amount?.Value), "KES"),
      });
    } catch {
      throw new WebhookRefused("reversed, but not an amount");
    }
  }

  return {
    name: "daraja",
    method: "mpesa",
    // M-Pesa Express cannot charge a phone without its owner's PIN.
    can: { monthly: false },
    refundsByWebhook: true,
    // The prompt stays on the phone for about a minute. Before that "not
    // paid" may still become "paid".
    askAfterS: 90,

    createIntent() {
      return Promise.resolve({ reference: undefined });
    },

    async confirm({ donationId, amount, reference, phone, screen }): Promise<Confirmation> {
      if (reference !== undefined) return { outcome: "accepted" };
      const shillings = wholeShillings(amount);
      if (shillings === undefined) return { outcome: "refused", code: "not_whole_shillings" };
      if (phone === undefined) return { outcome: "not_ready", code: "phone_required" };
      if (normalPhone(phone) !== TEST_PHONE)
        return { outcome: "not_ready", code: "test_phone_only" };
      const stop = await screen({ instrument: `phone:${normalPhone(phone)}` });
      if (stop !== undefined) return stop;
      let token: string;
      try {
        token = await accessToken();
      } catch (error) {
        // Nothing has been asked of the donor yet, so they can simply try again.
        if (!(error instanceof GatewayUnclear)) throw error;
        return { outcome: "not_ready", code: "provider_unavailable" };
      }
      const { status, text, errorCode } = await post("/mpesa/stkpush/v1/processrequest", token, {
        ...prompting(),
        TransactionType: "CustomerPayBillOnline",
        Amount: shillings,
        PartyA: TEST_PHONE,
        PartyB: shortcode,
        PhoneNumber: TEST_PHONE,
        CallBackURL: `${callbackBaseUrl}/api/webhooks/daraja/${donationId}/${secretOf(donationId)}`,
        // Shown to the donor, at most 12 characters. The end of our id, so
        // that a person can match a line on Safaricom's statement to a gift.
        AccountReference: `UPL${donationId.slice(-9).toUpperCase()}`,
        TransactionDesc: "Gift",
      });
      const answer = read(accepted, text);
      if (status === 200 && answer !== undefined) {
        return answer.ResponseCode === "0"
          ? { outcome: "accepted", reference: seal(answer.CheckoutRequestID) }
          : { outcome: "not_ready", code: "prompt_not_sent" };
      }
      if (status === 401 || (errorCode !== undefined && NOT_SENT.test(errorCode))) {
        return { outcome: "not_ready", code: "prompt_not_sent" };
      }
      throw new GatewayUnclear(`Daraja answered HTTP ${String(status)}`);
    },

    async fetchStatus(reference): Promise<PaymentStatus> {
      const id = open(reference);
      const { status, text } = await post("/mpesa/stkpushquery/v1/query", await accessToken(), {
        ...prompting(),
        CheckoutRequestID: id,
      });
      const answer = read(queried, text);
      if (status !== 200 || answer === undefined) {
        throw new GatewayUnclear(`Daraja answered a status query with HTTP ${String(status)}`);
      }
      const { MerchantRequestID, ResultCode } = answer;
      const payment = { ...unpaid, reference: MerchantRequestID };
      if (ResultCode === PAID) return statusOf({ ...payment, state: "paid", fee: noFee });
      if (ResultCode === STILL_WAITING) return statusOf({ ...payment, state: "pending" });
      const failureCode = FAILURES[ResultCode];
      // A code we do not know: nobody may guess what it means for the money.
      if (failureCode === undefined) {
        throw new GatewayUnclear(`Daraja says a payment is ${ResultCode.slice(0, 20)}`);
      }
      return statusOf({ ...payment, state: "failed", failureCode });
    },

    // Without the callback's address or the receipt we could not say how it ended,
    // or what to reverse. The receipt is missing when the gift's callback was lost.
    refundable: ({ receipt }) =>
      receipt !== null && credential !== undefined && options.callbackBaseUrl !== undefined,

    async refund({ refundId, receipt, amount }) {
      const shillings = wholeShillings(amount);
      if (receipt === null || credential === undefined || shillings === undefined) {
        throw new GatewayUnclear("this refund cannot be asked for");
      }
      const address = `${callbackBaseUrl}/api/webhooks/daraja/${refundId}/${secretOf(refundId, refundKey)}`;
      const { status, text } = await post("/mpesa/reversal/v1/request", await accessToken(), {
        Initiator: options.initiator?.name,
        SecurityCredential: credential,
        CommandID: "TransactionReversal",
        TransactionID: receipt,
        // M-Pesa does not look at it: it gives back all of it, or nothing.
        Amount: shillings,
        ReceiverParty: shortcode,
        // Spelt like this by Safaricom. 11 is a paybill or till number.
        RecieverIdentifierType: "11",
        ResultURL: address,
        QueueTimeOutURL: address,
        Remarks: "Gift refunded",
        Occasion: "",
      });
      const answer = read(z.object({ ResponseCode: code }), text);
      if (status !== 200 || answer?.ResponseCode !== "0") {
        throw new GatewayUnclear(`Daraja answered a reversal with HTTP ${String(status)}`);
      }
    },
    fetchDispute() {
      return Promise.reject(new GatewayRefusal("no_disputes"));
    },
    recentDisputes() {
      return Promise.resolve([]);
    },
    forgetCard() {
      return Promise.resolve();
    },

    // An `async` function, so that a refusal is a rejection like any other.
    // eslint-disable-next-line @typescript-eslint/require-await
    async parseWebhook({ params, body }) {
      const { id = "", secret = "" } = params;
      if (isUuidV7(id) && isSecret(secret, secretOf(id, refundKey))) {
        return refundNotice(id, body.toString("utf8"));
      }
      if (!isUuidV7(id) || !isSecret(secret, secretOf(id))) {
        throw new WebhookRefused("wrong callback address");
      }
      const result = read(callback, body.toString("utf8"))?.Body.stkCallback;
      if (result === undefined) throw new WebhookRefused("not a payment result");
      const { MerchantRequestID, CheckoutRequestID, ResultCode } = result;
      const tell = (payment: Partial<Payment> & Pick<Payment, "state">) => ({
        about: "donation" as const,
        donationId: id,
        told: {
          reference: seal(CheckoutRequestID),
          status: statusOf({ ...unpaid, reference: MerchantRequestID, ...payment }),
        },
      });
      if (ResultCode === STILL_WAITING) return tell({ state: "pending" });
      if (ResultCode !== PAID) {
        return tell({
          state: "failed",
          failureCode: FAILURES[ResultCode] ?? `mpesa_${ResultCode.slice(0, 20)}`,
        });
      }
      // The payer's phone number is here too. It goes no further.
      const item = (name: string) =>
        result.CallbackMetadata?.Item.find(({ Name }) => Name === name)?.Value;
      const [paid, receipt] = [item("Amount"), item("MpesaReceiptNumber")];
      if (typeof receipt !== "string" || (typeof paid !== "number" && typeof paid !== "string")) {
        throw new WebhookRefused("paid, but without an amount or receipt");
      }
      let amount: Money;
      try {
        amount = parse(String(paid), "KES");
      } catch {
        throw new WebhookRefused("paid, but not an amount");
      }
      return tell({ state: "paid", amount, fee: noFee, receipt });
    },
  };
}
