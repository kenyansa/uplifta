// The same journeys with PayPal's own card fields, in PayPal's real sandbox.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const SITE = "http://localhost:5171";
const MAILPIT = "http://127.0.0.1:18025";
/** PayPal's published test cards. They belong to nobody. */
const CARD = "4005519200000004";
const CARD_3DS = "4868719166101368";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
async function alwaysAsk(): Promise<string> {
  const paypal = "https://api-m.sandbox.paypal.com";
  const login = `${env["PAYPAL_CLIENT_ID"] ?? ""}:${env["PAYPAL_CLIENT_SECRET"] ?? ""}`;
  const entered = await fetch(`${paypal}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(login).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const { access_token } = (await entered.json()) as { access_token: string };
  const made = await fetch(`${paypal}/v2/checkout/orders`, {
    method: "POST",
    headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "EUR", value: "30.00" } }],
      payment_source: { card: { attributes: { verification: { method: "SCA_ALWAYS" } } } },
    }),
  });
  return ((await made.json()) as { id: string }).id;
}

let browser: Browser;
let page: Page;
const blocked: string[] = [];
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(() => browser.close());
beforeEach(async () => {
  const context = await browser.newContext({ locale: "en-GB" });
  page = await context.newPage();
  blocked.length = 0;
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) blocked.push(message.text());
  });
});

const field = (kind: string) =>
  page
    .frameLocator(`iframe[name*="__paypal_card_${kind}_field__"]`)
    .locator("input:visible")
    .first();

/** At a person's speed: typed faster, PayPal's fields lose digits. */
async function type(kind: string, digits: string) {
  await field(kind).click();
  await page.waitForTimeout(300);
  await field(kind).pressSequentially(digits, { delay: 80 });
}

async function pay(query: string, card = CARD, name = "Test Donor") {
  await page.goto(`${SITE}/give?${query}`);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await field("name").fill(name, { timeout: 40_000 });
  await type("number", card);
  await type("expiry", "1230");
  await type("cvv", "123");
  expect(await field("expiry").inputValue()).toBe("12 / 30");
  await page.getByRole("button", { name: /^Give [A-Z]{3}/ }).dblclick();
}
const thanked = () => page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 90_000 });

it("shows the whole of each field, and takes a gift", async () => {
  const confirms: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/confirm")) confirms.push(request.url());
  });
  await pay("currency=GBP&amount=21&country=MW");
  const cut = await page
    .locator('iframe[name*="_field__"]')
    .evaluateAll((frames) =>
      frames.some((frame) => {
        const box = frame.closest('[role="group"] > div');
        return frame.clientHeight > (box?.clientHeight ?? 0);
      }),
    )
    // The page may have moved on already.
    .catch(() => false);
  expect(cut).toBe(false);
  await thanked();
  expect(confirms).toHaveLength(1);
  expect(blocked).toEqual([]);
});

it("says so when the bank refuses the card", async () => {
  await pay("currency=USD&amount=10", CARD, "CCREJECT-REFUSED");
  await page
    .getByRole("heading", { name: "The payment did not go through" })
    .waitFor({ timeout: 90_000 });
});

it("lets the donor's bank ask them first", async () => {
  // PayPal asks only where the law requires it, which its test cards never
  // trigger. So this order always asks; it belongs to no gift, and is not paid.
  const order = await alwaysAsk();
  await page.route(/\/api\/donations\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    const gift = (await response.json()) as object;
    await route.fulfill({ response, json: { ...gift, gateway_order: order } });
  });
  const confirmed = page.waitForRequest(/\/confirm$/, { timeout: 60_000 });
  await page.route(/\/confirm$/, (route) => route.abort());
  await pay("currency=EUR&amount=30", CARD_3DS);
  const bank = await vi.waitFor(
    () => {
      const frame = page.frames().find((candidate) => candidate.url().includes("getOtp"));
      if (frame === undefined) throw new Error("the bank has not asked yet");
      return frame;
    },
    { timeout: 60_000, interval: 500 },
  );
  // PayPal's cookie question can lie over the bank's button.
  await page.waitForTimeout(4000);
  for (const frame of page.frames()) {
    const decline = frame.getByRole("button", { name: "Decline" });
    if ((await decline.count().catch(() => 0)) > 0) await decline.first().click();
  }
  await bank.locator("#otp").pressSequentially("1234", { delay: 80 });
  await bank.locator("#submit-button").click();
  await confirmed;
});

it("gives every month, stops, and returns the first gift", async () => {
  const email = `live-${String(Date.now())}@example.org`;
  await page.goto(`${SITE}/sign-in`);
  await page.getByLabel("Your email address").fill(email);
  await page.getByRole("button", { name: "Email me a link" }).click();
  const link = await vi.waitFor(
    async () => {
      const query = encodeURIComponent(`to:"${email}"`);
      const found = await fetch(`${MAILPIT}/api/v1/search?query=${query}`);
      const { messages } = (await found.json()) as { messages: { ID: string }[] };
      const message = await fetch(`${MAILPIT}/api/v1/message/${messages[0]?.ID ?? "none"}`);
      const { Text } = (await message.json()) as { Text: string };
      const href = /http\S+#link=\S+/.exec(Text)?.[0];
      if (href === undefined) throw new Error("no link yet");
      return href;
    },
    { timeout: 20_000, interval: 300 },
  );
  await page.goto("about:blank");
  await page.goto(link);
  await page.getByRole("button", { name: "Sign me in" }).click();
  await page.getByText("No gifts here yet").waitFor();

  await pay("currency=GBP&amount=15&schedule=monthly&country=UG");
  await thanked();
  await page.getByRole("link", { name: "See your giving" }).click();
  await page.getByRole("button", { name: "Stop this gift" }).click();
  await page.getByRole("button", { name: "Yes, stop it" }).click();
  await page.getByText("Stopped").waitFor();
  await page.getByRole("link", { name: /GBP 15.00/ }).click();
  await page.getByRole("button", { name: "Take this gift back" }).click();
  await page.getByRole("button", { name: "Yes, return it" }).click();
  await page.getByText("Returned to you").waitFor({ timeout: 60_000 });
});
