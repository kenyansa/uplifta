// The same gifts as in donations.test.ts, against PayPal's real sandbox.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { runDue } from "../../src/jobs.ts";
import { SANDBOX } from "../../src/paypal.ts";
import { payPalFrom } from "../../src/server.ts";
import { startDonations, type TestDonations } from "../helpers.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
const donor = { id: "sandbox-donor", roles: ["donor"] };
const approver = { id: "finance-1", roles: ["finance_approver"] };
/** PayPal's published test cards. They belong to nobody. */
const CARD = "4005519200000004";
const CARD_3DS = "4868719166101368";

let svc: TestDonations;
let token: string;
beforeAll(async () => {
  svc = await startDonations(inject("pgUrl"), { paypal: payPalFrom(env) });
  const login = `${env["PAYPAL_CLIENT_ID"] ?? ""}:${env["PAYPAL_CLIENT_SECRET"] ?? ""}`;
  const response = await fetch(`${SANDBOX}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(login).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  token = ((await response.json()) as { access_token: string }).access_token;
});
afterAll(() => svc.close());

/** What PayPal's card fields do in the donor's browser. Our services never see a card. */
async function enterCard(
  order: string | null,
  options: { name?: string; challenge?: boolean } = {},
) {
  const response = await fetch(
    `${SANDBOX}/v2/checkout/orders/${order ?? ""}/confirm-payment-source`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        payment_source: {
          card: {
            number: options.challenge === true ? CARD_3DS : CARD,
            expiry: "2030-12",
            security_code: "123",
            name: options.name ?? "Test Donor",
            billing_address: {
              address_line_1: "1 Test Street",
              admin_area_2: "London",
              postal_code: "SW1A 1AA",
              country_code: "GB",
            },
            ...(options.challenge === true
              ? {
                  attributes: { verification: { method: "SCA_ALWAYS" } },
                  experience_context: {
                    return_url: "https://example.com/done",
                    cancel_url: "https://example.com/canceled",
                  },
                }
              : {}),
          },
        },
      }),
    },
  );
  const body = (await response.json()) as { links?: { rel: string; href: string }[] };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.links?.find((link) => link.rel === "payer-action")?.href;
}

async function pay(options: Parameters<typeof enterCard>[1] = {}, gift: object = {}) {
  const who = "schedule" in gift ? donor : "guest";
  const { body } = await svc.give(who, gift);
  expect(body.status).toBe("requires_action");
  await enterCard(body.gateway_order, options);
  await svc.confirm(body.donation_id, who);
  await svc.later();
  return svc.see(body.donation_id, who);
}

it("a gift is paid, then refunded in full, once", async () => {
  const gift = await pay();
  expect(gift).toMatchObject({ status: "succeeded", card: { brand: "VISA", last4: "0004" } });
  const path = `/donations/${gift.donation_id}/refund`;
  const back = await svc.call(approver, "POST", path, { reason: "Sandbox test" });
  expect(back.body.status).toBe("refunded");
  const sent = await svc.eventsOf(gift.donation_id);
  expect(sent.map((event) => event.type)).toEqual(["donation.succeeded", "donation.refunded"]);
  // Found by the id we gave it, not added as a second refund.
  const { rows } = await svc.pool.query("SELECT status FROM refunds WHERE donation_id = $1", [
    gift.donation_id,
  ]);
  expect(rows).toEqual([{ status: "completed" }]);
});

it("a declined card fails the gift", async () => {
  const gift = await pay({ name: "CCREJECT-BANK_ERROR" });
  expect(gift).toMatchObject({ status: "failed", failure_code: "processor_5100" });
});

it("3-D Secure: no money before the challenge, paid after it", async () => {
  const { body } = await svc.give("guest");
  const challenge = await enterCard(body.gateway_order, { challenge: true });
  expect((await svc.confirm(body.donation_id)).body.status).toBe("requires_action");

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(challenge ?? "");
    for (let n = 0; n < 60 && !page.url().startsWith("https://example.com"); n++) {
      for (const frame of page.frames()) {
        const field = frame
          .locator(
            "input[type=text]:visible, input[type=password]:visible, input[type=tel]:visible",
          )
          .first();
        if ((await field.count().catch(() => 0)) > 0) {
          await field.fill("1234").catch(() => undefined);
          await field.press("Enter").catch(() => undefined);
          break;
        }
      }
      await page.waitForTimeout(1000);
    }
    expect(page.url()).toContain("liability_shift=POSSIBLE");
  } finally {
    await browser.close();
  }
  expect((await svc.confirm(body.donation_id)).body.status).toBe("processing");
  await svc.later();
  expect((await svc.see(body.donation_id)).status).toBe("succeeded");
});

it("a monthly gift saves the card, charges it a month later, and forgets it when stopped", async () => {
  const first = await pay(
    {},
    { schedule: "monthly", amount: { amount_minor: "1200", currency: "JPY" } },
  );
  expect(first.status).toBe("succeeded");
  const giftId = first.monthly_gift_id;
  expect(giftId).not.toBeNull();
  await svc.pool.query("UPDATE donations SET period = period - 31 WHERE monthly_gift_id = $1", [
    giftId,
  ]);
  await svc.pool.query(
    `UPDATE monthly_gifts SET started_on = started_on - 31, period = current_date,
       charge_on = current_date WHERE id = $1`,
    [giftId],
  );
  await runDue(svc.engine);
  await svc.later();
  const { rows } = await svc.pool.query<{ status: string }>(
    "SELECT status FROM donations WHERE monthly_gift_id = $1 ORDER BY created_at",
    [giftId],
  );
  expect(rows).toEqual([{ status: "succeeded" }, { status: "succeeded" }]);
  await svc.call(donor, "POST", `/monthly-gifts/${giftId ?? ""}/cancel`);
  await runDue(svc.engine);
  const { rows: cards } = await svc.pool.query(
    "SELECT card_token FROM monthly_gifts WHERE id = $1",
    [giftId],
  );
  expect(cards).toEqual([{ card_token: null }]);
});

it("disputes can be listed", async () => {
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  expect(await svc.engine.gateways.paypal.recentDisputes(since)).toBeInstanceOf(Array);
});
