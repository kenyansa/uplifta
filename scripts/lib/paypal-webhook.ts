// Tells PayPal's sandbox where to send webhooks (PLAN 1.6).
import type { Fetch } from "./sandboxes.ts";

const BASE = "https://api-m.sandbox.paypal.com";
/** The gateway's route (services/api-gateway/src/routes.ts). */
const PATH = "/api/webhooks/paypal";
const EVENTS = [
  "PAYMENT.CAPTURE.COMPLETED",
  "PAYMENT.CAPTURE.DECLINED",
  "PAYMENT.CAPTURE.DENIED",
  "PAYMENT.CAPTURE.PENDING",
  "PAYMENT.CAPTURE.REFUNDED",
  "PAYMENT.CAPTURE.REVERSED",
  "CUSTOMER.DISPUTE.CREATED",
  "CUSTOMER.DISPUTE.UPDATED",
  "CUSTOMER.DISPUTE.RESOLVED",
].map((name) => ({ name }));

interface Webhook {
  id: string;
  url: string;
}

/**
 * Points our webhook at `publicUrl` and returns its id, which is needed to
 * check signatures. The tunnel's address is new each time, so a webhook that
 * exists is moved, not replaced: its id stays, and services need no restart.
 * Other apps' webhooks are left alone.
 */
export async function registerPayPalWebhook(
  publicUrl: string,
  keys: { clientId: string; clientSecret: string },
  fetch: Fetch,
): Promise<string> {
  const call = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
  ) => {
    const response = await fetch(BASE + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    // Without the body: it may quote the keys.
    if (!response.ok) throw new Error(`PayPal answered HTTP ${String(response.status)}`);
    return response.json();
  };
  const login = Buffer.from(`${keys.clientId}:${keys.clientSecret}`).toString("base64");
  const { access_token } = (await call(
    "POST",
    "/v1/oauth2/token",
    { authorization: `Basic ${login}`, "content-type": "application/x-www-form-urlencoded" },
    "grant_type=client_credentials",
  )) as { access_token: string };
  const headers = { authorization: `Bearer ${access_token}`, "content-type": "application/json" };

  const url = publicUrl + PATH;
  const { webhooks } = (await call("GET", "/v1/notifications/webhooks", headers)) as {
    webhooks: Webhook[];
  };
  const ours = webhooks.find((webhook) => webhook.url.endsWith(PATH));
  if (ours === undefined) {
    const body = JSON.stringify({ url, event_types: EVENTS });
    return ((await call("POST", "/v1/notifications/webhooks", headers, body)) as Webhook).id;
  }
  if (ours.url !== url) {
    const changes = [
      { op: "replace", path: "/url", value: url },
      { op: "replace", path: "/event_types", value: EVENTS },
    ];
    await call("PATCH", `/v1/notifications/webhooks/${ours.id}`, headers, JSON.stringify(changes));
  }
  return ours.id;
}
