// PayPal as the sandbox was seen to behave on 2026-12-15 (docs/sandboxes.md),
// with faults on demand. `npm run test:paypal` checks the real one.
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface Amount {
  currency_code: string;
  value: string;
}
interface Capture {
  id: string;
  status: string;
  amount: Amount;
  custom_id: string;
  seller_receivable_breakdown: { paypal_fee: Amount };
  processor_response: { response_code: string };
}
interface Order {
  id: string;
  custom_id: string;
  invoice_id: string;
  amount: Amount;
  vault: boolean;
  verification: string;
  card?: {
    name: string;
    last_digits: string;
    bin?: string;
    expiry?: string;
    shift?: string;
    challenge?: boolean;
  };
  token?: string;
  captures: Capture[];
  refunds: { id: string; status: string; amount: Amount; invoice_id?: string }[];
}
interface Dispute {
  dispute_id: string;
  status: string;
  dispute_amount: Amount;
  disputed_transactions: { seller_transaction_id: string }[];
  dispute_outcome?: { outcome_code: string };
}

/** `before`: PayPal does nothing. `after`: it does it, and the answer is lost. */
export interface Fault {
  match: RegExp;
  when: "before" | "after";
  how: "500" | "hang" | "refuse";
  times: number;
}

const id = () => randomBytes(8).toString("hex").toUpperCase();
const sign = (text: string) => createHmac("sha256", "fake-paypal").update(text).digest("hex");

export async function startFakePayPal() {
  const orders = new Map<string, Order>();
  const disputes = new Map<string, Dispute>();
  const tokens = new Map<string, { name: string }>();
  const invoices = new Set<string>();
  const answered = new Map<string, { status: number; body: unknown }>();
  const faults: Fault[] = [];
  const calls: string[] = [];
  /** How many times money was taken or given back. */
  const moved = { captures: 0, refunds: 0 };

  const refuse = (status: number, issue: string) => ({ status, body: { details: [{ issue }] } });
  const show = (order: Order) => ({
    id: order.id,
    // With a 3-D Secure question, also an answered one, it stays CREATED.
    status:
      order.captures.length > 0
        ? "COMPLETED"
        : order.card !== undefined && !order.card.challenge && order.card.shift === undefined
          ? "APPROVED"
          : "CREATED",
    payment_source: order.card && {
      card: {
        brand: "VISA",
        name: order.card.name,
        last_digits: order.card.last_digits,
        expiry: order.card.expiry ?? "2030-12",
        bin_details: { bin: order.card.bin ?? "40055192" },
        ...(order.card.shift === undefined
          ? {}
          : {
              authentication_result: {
                liability_shift: order.card.shift,
                three_d_secure: { enrollment_status: "Y" },
              },
            }),
        ...(order.token === undefined ? {} : { attributes: { vault: { id: order.token } } }),
      },
    },
    purchase_units: [{ payments: { captures: order.captures, refunds: order.refunds } }],
  });

  function handle(method: string, path: string, body: Record<string, unknown>, raw: string) {
    if (path === "/v1/oauth2/token") {
      return { status: 200, body: { access_token: "t", expires_in: 32400 } };
    }
    if (path === "/v1/notifications/verify-webhook-signature") {
      const event = raw.slice(raw.indexOf('"webhook_event":') + 16, -1);
      const good = body["transmission_sig"] === sign(event) && body["webhook_id"] === "WH-1";
      return { status: 200, body: { verification_status: good ? "SUCCESS" : "FAILURE" } };
    }
    if (method === "POST" && path === "/v2/checkout/orders") {
      const [unit] = body["purchase_units"] as [Order];
      const order: Order = {
        id: id(),
        custom_id: unit.custom_id,
        invoice_id: unit.invoice_id,
        amount: unit.amount,
        vault: raw.includes("store_in_vault"),
        verification: /"method":"(\w+)"/.exec(raw)?.[1] ?? "",
        captures: [],
        refunds: [],
      };
      orders.set(order.id, order);
      return { status: 201, body: show(order) };
    }
    const orderId = /^\/v2\/checkout\/orders\/(\w+)/.exec(path)?.[1];
    if (orderId !== undefined) {
      const order = orders.get(orderId);
      if (order === undefined) return refuse(404, "INVALID_RESOURCE_ID");
      if (method === "GET") return { status: 200, body: show(order) };
      if (order.captures.length > 0) return refuse(422, "ORDER_ALREADY_CAPTURED");
      const vaultId = /"vault_id":"(\w+)"/.exec(raw)?.[1];
      let name = order.card?.name;
      if (vaultId !== undefined) {
        const saved = tokens.get(vaultId);
        if (saved === undefined) return refuse(403, "PERMISSION_DENIED");
        ({ name } = saved);
        order.card = { name, last_digits: "0004" };
      }
      if (name === undefined) return refuse(422, "ORDER_NOT_APPROVED");
      // No look at the 3-D Secure question: PayPal does not check it either.
      if (invoices.has(order.invoice_id)) return refuse(422, "DUPLICATE_INVOICE_ID");
      const declined = name.startsWith("CCREJECT");
      if (!declined) {
        invoices.add(order.invoice_id);
        moved.captures++;
        if (order.vault) {
          order.token = id();
          tokens.set(order.token, { name });
        }
      }
      const zeroDecimal = order.amount.currency_code === "JPY";
      order.captures.push({
        id: id(),
        // The order is COMPLETED either way: only this says that it failed.
        status: declined ? "DECLINED" : "COMPLETED",
        amount: order.amount,
        custom_id: order.custom_id,
        seller_receivable_breakdown: {
          paypal_fee: {
            currency_code: order.amount.currency_code,
            value: zeroDecimal ? "98" : "0.88",
          },
        },
        processor_response: { response_code: declined ? "5100" : "0000" },
      });
      return { status: 201, body: show(order) };
    }
    const captureId = /^\/v2\/payments\/captures\/(\w+)\/refund$/.exec(path)?.[1];
    if (captureId !== undefined) {
      const order = [...orders.values()].find((o) => o.captures[0]?.id === captureId);
      const [capture] = order?.captures ?? [];
      if (order === undefined || capture === undefined) return refuse(404, "INVALID_RESOURCE_ID");
      if (capture.status === "REFUNDED") return refuse(422, "CAPTURE_FULLY_REFUNDED");
      const refund = {
        id: id(),
        status: "COMPLETED",
        amount: (body["amount"] as Amount | undefined) ?? capture.amount,
        invoice_id: String(body["invoice_id"]),
      };
      order.refunds.push(refund);
      const total = order.refunds.reduce(
        (all, r) => all + Math.round(Number(r.amount.value) * 100),
        0,
      );
      const full = total === Math.round(Number(capture.amount.value) * 100);
      capture.status = full ? "REFUNDED" : "PARTIALLY_REFUNDED";
      moved.refunds++;
      return { status: 201, body: refund };
    }
    if (path.startsWith("/v3/vault/payment-tokens/")) {
      tokens.delete(path.split("/").at(-1) ?? "");
      return { status: 204, body: undefined };
    }
    if (path.startsWith("/v1/customer/disputes?")) {
      return { status: 200, body: { items: [...disputes.values()] } };
    }
    const dispute = disputes.get(path.split("/").at(-1) ?? "");
    return dispute === undefined
      ? refuse(404, "INVALID_RESOURCE_ID")
      : { status: 200, body: dispute };
  }

  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const [method = "", path = ""] = [request.method, request.url];
      const name = `${method} ${path}`;
      calls.push(name);
      const fault = faults.find((f) => f.times > 0 && f.match.test(name));
      if (fault !== undefined) fault.times--;
      const key = `${name} ${String(request.headers["paypal-request-id"])}`;
      let answer = answered.get(key);
      if (answer === undefined && fault?.when !== "before") {
        const body = raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : {};
        answer = handle(method, path, body, raw);
        // A repeated request gets the first answer, if that was a yes.
        if (method === "POST" && answer.status < 300) answered.set(key, answer);
      }
      if (fault?.how === "hang") return;
      const { status, body } =
        fault === undefined
          ? (answer ?? refuse(500, ""))
          : fault.how === "refuse"
            ? refuse(422, "REFUND_NOT_ALLOWED")
            : refuse(500, "X");
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    })();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");

  const find = (donationId: string) => {
    const order = [...orders.values()].find((o) => o.custom_id === donationId);
    if (order === undefined) throw new Error("PayPal has no such order");
    return order;
  };
  const delivery = (event_type: string, resource: object) => {
    // Spaced as PayPal might: a parsed and rewritten body would not match.
    const body = JSON.stringify({ id: id(), event_type, resource }, undefined, 1);
    return {
      body,
      headers: {
        "content-type": "application/json",
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url": "https://api.sandbox.paypal.com/cert",
        "paypal-transmission-id": id(),
        "paypal-transmission-sig": sign(body),
        "paypal-transmission-time": new Date().toISOString(),
      },
    };
  };

  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    calls,
    faults,
    moved,
    tokens,
    orders,
    find,
    /** What PayPal's card fields do in the donor's browser. */
    enterCard(donationId: string, card: Partial<NonNullable<Order["card"]>> = {}) {
      find(donationId).card = { name: "Test Donor", last_digits: "0004", ...card };
    },
    /** The webhook for what has become of a gift. */
    captureWebhook(donationId: string) {
      const { captures, refunds } = find(donationId);
      const [capture] = captures;
      const kind = refunds.length > 0 ? "REFUNDED" : (capture?.status ?? "PENDING");
      return delivery(`PAYMENT.CAPTURE.${kind}`, { custom_id: donationId, id: capture?.id });
    },
    /** Someone refunds in PayPal's own dashboard. */
    refundThere(donationId: string, value: string) {
      const order = find(donationId);
      const [capture] = order.captures;
      if (capture === undefined) throw new Error("nothing to refund");
      order.refunds.push({
        id: id(),
        status: "COMPLETED",
        amount: { currency_code: order.amount.currency_code, value },
      });
      capture.status = "PARTIALLY_REFUNDED";
    },
    dispute(donationId: string, value?: string) {
      const { captures, amount } = find(donationId);
      const dispute: Dispute = {
        dispute_id: `PP-D-${id()}`,
        status: "OPEN",
        dispute_amount: { ...amount, ...(value === undefined ? {} : { value }) },
        disputed_transactions: [{ seller_transaction_id: captures[0]?.id ?? "" }],
      };
      disputes.set(dispute.dispute_id, dispute);
      return {
        id: dispute.dispute_id,
        resolve(outcome_code: string) {
          dispute.status = "RESOLVED";
          dispute.dispute_outcome = { outcome_code };
        },
        webhook: () =>
          delivery(
            dispute.status === "OPEN" ? "CUSTOMER.DISPUTE.CREATED" : "CUSTOMER.DISPUTE.RESOLVED",
            { dispute_id: dispute.dispute_id },
          ),
      };
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
export type FakePayPal = Awaited<ReturnType<typeof startFakePayPal>>;
