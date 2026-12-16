import { expect, it } from "vitest";
import { registerPayPalWebhook } from "./lib/paypal-webhook.ts";

const keys = { clientId: "id", clientSecret: "x" };

function fakePayPal(webhooks: { id: string; url: string }[]) {
  const calls: string[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    calls.push(`${method} ${path}`);
    if (path.endsWith("/token")) return Promise.resolve(Response.json({ access_token: "t" }));
    if (method === "GET") return Promise.resolve(Response.json({ webhooks }));
    return Promise.resolve(Response.json({ id: "NEW", sent: init?.body }));
  };
  return { calls, fetch };
}

it("creates a webhook the first time, and leaves other apps' alone", async () => {
  const paypal = fakePayPal([{ id: "THEIRS", url: "https://shop.test/hooks" }]);
  expect(await registerPayPalWebhook("https://a.test", keys, paypal.fetch)).toBe("NEW");
  expect(paypal.calls.at(-1)).toBe("POST /v1/notifications/webhooks");
});

it("moves ours to the new address, keeping its id", async () => {
  const ours = { id: "OURS", url: "https://old.test/api/webhooks/paypal" };
  const paypal = fakePayPal([ours]);
  expect(await registerPayPalWebhook("https://new.test", keys, paypal.fetch)).toBe("OURS");
  expect(paypal.calls.at(-1)).toBe("PATCH /v1/notifications/webhooks/OURS");
});

it("does nothing when the address is right already", async () => {
  const ours = { id: "OURS", url: "https://a.test/api/webhooks/paypal" };
  const paypal = fakePayPal([ours]);
  expect(await registerPayPalWebhook("https://a.test", keys, paypal.fetch)).toBe("OURS");
  expect(paypal.calls.at(-1)).toBe("GET /v1/notifications/webhooks");
});

it("says what went wrong without quoting the keys", async () => {
  const refuse = () => Promise.resolve(new Response("id:x is wrong", { status: 401 }));
  await expect(registerPayPalWebhook("https://a.test", keys, refuse)).rejects.toThrow(
    /^PayPal answered HTTP 401$/,
  );
});
