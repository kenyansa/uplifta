// What a donor does, from the first page to the refund, in a real browser.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type axeCore from "axe-core";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { startStack, type Stack } from "./stack.ts";

type Axe = typeof axeCore;
const PHONE = { width: 375, height: 740 };
const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
/** Set SCREENSHOTS to a folder to look at every page. */
const pictures = process.env["SCREENSHOTS"];

/**
 * PayPal's script, as far as our page uses it, with fields of the same size. The
 * real one puts each in a frame of its own: `npm run test:paypal-fields`.
 */
const FAKE_SDK = `(() => {
  const name = document.currentScript.dataset.namespace;
  window[name] = { CardFields(options) {
    const inputs = {};
    const field = (key, label) => () => ({ render: async (box) => {
      const input = document.createElement("input");
      input.setAttribute("aria-label", label + " (PayPal)");
      input.style.cssText = "box-sizing:border-box;width:calc(100% - 12px);height:50px;margin:6px;padding:12px;border:1px solid";
      box.append(input);
      inputs[key] = input;
    } });
    return {
      isEligible: () => true,
      NameField: field("name", "Name"), NumberField: field("number", "Number"),
      ExpiryField: field("expiry", "Expiry"), CVVField: field("cvv", "Code"),
      // Half a second behind, as the real one was seen to be.
      getState: async () => {
        const now = Object.values(inputs).every((i) => i.value !== "");
        const valid = window.knownToPayPal === true;
        setTimeout(() => { window.knownToPayPal = now; }, 500);
        return { isFormValid: valid };
      },
      submit: async () => {
        const order = await options.createOrder();
        console.log("card sent");
        await window.fakePayPalApprove(order, inputs.name.value);
        options.onApprove({ orderID: order });
      },
    };
  } };
})();`;

let stack: Stack;
let browser: Browser;
const contexts: BrowserContext[] = [];
/** What the browser complained about: blocked by our policy, or an error in our code. */
const complaints: string[] = [];

beforeAll(async () => {
  stack = await startStack({
    pgUrl: inject("pgUrl"),
    redisUrl: inject("redisUrl"),
    brokers: inject("kafkaBrokers"),
  });
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await stack.close();
});
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  expect(complaints.splice(0)).toEqual([]);
});

async function visit(options: { viewport?: { width: number; height: number } } = {}) {
  const context = await browser.newContext({
    locale: "en-GB",
    reducedMotion: "reduce",
    ...options,
  });
  contexts.push(context);
  await context.exposeFunction("fakePayPalApprove", (order: string, name: string) => {
    const found = stack.paypal.orders.get(order);
    if (found === undefined) throw new Error("PayPal has no such order");
    // Another card for every donor, as in life: one card has a limit of its own.
    const last_digits = String(stack.paypal.orders.size).padStart(4, "0");
    found.card = { name, last_digits };
  });
  await context.route("https://www.paypal.com/sdk/js*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: FAKE_SDK }),
  );
  const page = await context.newPage();
  page.on("pageerror", (error) => complaints.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") complaints.push(message.text());
  });
  return page;
}

async function checkAccess(page: Page, name: string) {
  await page.evaluate(axe);
  const found = await page.evaluate(async () => {
    const { run } = (window as unknown as { axe: Axe }).axe;
    const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
    const { violations } = await run(document, { runOnly: tags });
    return violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ html }) => html).join(" ")}`);
  });
  expect(found, name).toEqual([]);
  const width = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    document.documentElement.clientWidth,
  ]);
  expect(width[0], `${name} scrolls sideways`).toBeLessThanOrEqual(width[1] ?? 0);
  if (pictures !== undefined) {
    mkdirSync(pictures, { recursive: true });
    const size = String(page.viewportSize()?.width);
    await page.screenshot({ path: `${pictures}/${name}-${size}.png`, fullPage: true });
  }
}

async function enterCard(page: Page, name = "Test Donor") {
  await page.getByLabel("Name (PayPal)").fill(name);
  await page.getByLabel("Number (PayPal)").fill("4005519200000004");
  await page.getByLabel("Expiry (PayPal)").fill("12/30");
  await page.getByLabel("Code (PayPal)").fill("123");
}

async function linkSentTo(email: string): Promise<string> {
  const links = async () =>
    (await stack.emailsTo(email)).flatMap(({ text }) => /http\S+#link=\S+/.exec(text)?.[0] ?? []);
  return vi.waitFor(async () => (await links())[0] ?? Promise.reject(new Error("no link yet")), {
    timeout: 20_000,
    interval: 200,
  });
}
async function signIn(page: Page, email: string) {
  await page.goto(`${stack.site}/sign-in`);
  await page.getByLabel("Your email address").fill(email);
  await page.getByRole("button", { name: "Email me a link" }).click();
  await page.getByRole("heading", { name: "Look in your inbox" }).waitFor();
  const link = await linkSentTo(email);
  await page.goto("about:blank");
  await page.goto(link);
  await page.getByRole("button", { name: "Sign me in" }).click();
  return link;
}
async function give(page: Page, query: string) {
  await page.goto(`${stack.site}/give?${query}`);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await enterCard(page);
  await page.getByRole("button", { name: /^Give / }).click();
  await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });
}

/** As long as Playwright waits for anything on a page: vitest's own poll gives up after a second. */
const ON_PAGE = { timeout: 30_000 };

describe("a guest", () => {
  it("gives by card once, however often they click, and gets a receipt by email", async () => {
    const page = await visit();
    await page.goto(stack.site);
    await checkAccess(page, "home");
    await page.getByText("GBP 50.00").click();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Where it helps").selectOption("Malawi");
    await page.getByLabel("Email for your receipt").fill("guest@example.org");
    await checkAccess(page, "give");

    const orders = stack.paypal.orders.size;
    const { captures } = stack.paypal.moved;
    await page.getByRole("button", { name: "Continue to payment" }).dblclick();
    await enterCard(page);
    expect(stack.paypal.orders.size).toBe(orders + 1);
    await checkAccess(page, "pay");
    const button = page.getByRole("button", { name: "Give GBP 50.00" });
    await button.dblclick();
    // As long as the gateway lets the payment take (PAYMENT_TIMEOUT_MS): asking PayPal and
    // risk-svc took over 30 s once on a busy machine.
    await page.getByText("waiting for your payment").waitFor({ timeout: 45_000 });
    await checkAccess(page, "waiting");

    await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });
    const number = /UPL-\d{4}-\d{6}/.exec(await page.locator("main").innerText())?.[0];
    expect(number).toBeDefined();
    await checkAccess(page, "thank-you");
    const [receipt, ...more] = await vi.waitFor(
      async () => {
        const emails = await stack.emailsTo("guest@example.org");
        expect(emails.length).toBeGreaterThan(0);
        return emails;
      },
      { timeout: 30_000, interval: 300 },
    );
    expect(more).toEqual([]);
    expect(receipt?.subject).toContain(number);
    expect(receipt?.text).toContain("GBP 50.00");
    expect(receipt?.text).toContain("Malawi");
    expect(stack.paypal.moved.captures).toBe(captures + 1);
  });

  it("can try again when the connection drops after PayPal took the card", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/give?currency=GBP&amount=11`);
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await enterCard(page);
    const { captures } = stack.paypal.moved;
    let approvals = 0;
    page.on("console", (message) => {
      if (message.text() === "card sent") approvals++;
    });
    await page.route(/\/confirm$/, (route) => route.abort(), { times: 1 });
    const button = page.getByRole("button", { name: "Give GBP 11.00" });
    await button.click();
    await page.getByText("We could not reach Uplifta").waitFor();
    await button.click();
    await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });
    expect(approvals).toBe(1);
    expect(stack.paypal.moved.captures).toBe(captures + 1);
    complaints.splice(0, complaints.length, ...complaints.filter((c) => !c.includes("ERR_FAILED")));
  });

  it("is told when the bank says no, and can start again with the same gift", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/give?currency=EUR&amount=12.50&country=KE`);
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await enterCard(page, "CCREJECT-REFUSED");
    await page.getByRole("button", { name: "Give EUR 12.50" }).click();
    await page
      .getByRole("heading", { name: "The payment did not go through" })
      .waitFor({ timeout: 40_000 });
    await checkAccess(page, "failed");
    await page.getByRole("link", { name: "Start again" }).click();
    await expect.poll(() => page.getByLabel("Amount in EUR").inputValue(), ON_PAGE).toBe("12.50");
  });

  it("can try another card each time the bank refuses one", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/give?currency=GBP&amount=13`);
    await page.getByRole("button", { name: "Continue to payment" }).click();
    const button = page.getByRole("button", { name: "Give GBP 13.00" });
    stack.paypal.faults.push({ match: /\/capture$/, when: "before", how: "refuse", times: 2 });
    for (let refused = 0; refused < 2; refused++) {
      await enterCard(page);
      const answered = page.waitForResponse(/\/confirm$/);
      await button.click();
      await answered;
      await page.getByText("Another card may work").waitFor();
      await expect.poll(() => page.getByLabel("Number (PayPal)").inputValue(), ON_PAGE).toBe("");
    }
    await enterCard(page);
    await button.click();
    await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });
  });

  it("is asked their name for a large gift, and is told plainly when we will not take it", async () => {
    const page = await visit({ viewport: PHONE });
    await page.goto(`${stack.site}/give?currency=GBP&amount=799`);
    await page.getByRole("button", { name: "Continue to payment" }).waitFor();
    expect(await page.getByLabel("Your full name").count()).toBe(0);
    await page.getByLabel("Amount in GBP").fill("900");
    const next = page.getByRole("button", { name: "Continue to payment" });
    await next.click();
    await page.getByText("Enter your full name, as on").waitFor();
    await checkAccess(page, "give-large");
    // From the mock list in risk-svc.
    await page.getByLabel("Your full name").fill("Viktor Dragomirek");
    const orders = stack.paypal.orders.size;
    await next.click();
    await page.getByText("We could not accept this gift").waitFor();
    await checkAccess(page, "not-accepted");
    expect(stack.paypal.orders.size).toBe(orders);
  });

  it("is told what is wrong with an amount before anything is sent", async () => {
    const page = await visit();
    const orders = stack.paypal.orders.size;
    for (const [query, message] of [
      ["currency=GBP&amount=0.50", "Between GBP 1.00 and GBP 10,000.00."],
      ["currency=GBP&amount=ten", "Enter an amount such as 25"],
      ["currency=JPY&amount=10.5", "Use a whole number"],
    ] as const) {
      await page.goto(`${stack.site}/give?${query}`);
      await page.getByRole("button", { name: "Continue to payment" }).click();
      await page.getByText(message).waitFor();
    }
    await checkAccess(page, "give-wrong");
    expect(stack.paypal.orders.size).toBe(orders);
  });

  it("gives shillings with M-Pesa", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/give?currency=KES&amount=1000`);
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await page.getByLabel("Your M-Pesa number").fill("12");
    await page.getByRole("button", { name: "Send the request" }).click();
    await page.getByText("Enter a Kenyan mobile number").first().waitFor();
    await page.getByLabel("Your M-Pesa number").fill("254 708 374 149");
    await checkAccess(page, "pay-mpesa");
    await page.getByRole("button", { name: "Send the request" }).dblclick();
    await page.getByText("Enter your M-Pesa PIN").waitFor();
    expect(stack.safaricom.pushes).toHaveLength(1);
    const id = page.url().split("/").at(-1) ?? "";
    stack.safaricom.donorAnswers(id, 0);
    const { url, ...callback } = stack.safaricom.callback(id);
    const heard = await fetch(`${stack.gateway}/api${url}`, { method: "POST", ...callback });
    expect(heard.status).toBe(200);
    await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });
  });
});

describe("anyone", () => {
  it("sees our impact, with small groups of families never shown on their own", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/`);
    await page.getByRole("link", { name: "Our impact" }).click();
    await page.getByRole("heading", { name: "Our impact" }).waitFor();
    await page.getByText("Put into programmes").waitFor();
    await page.getByText("Families reached").waitFor();
    await page.getByText("is not shown, to keep them from being recognised").waitFor();
    await checkAccess(page, "impact");
    const answer = await fetch(`${stack.gateway}/api/insights/impact`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ smallest_group: 10 });
  });

  it("sees every figure of our impact inside its box, however large", async () => {
    const page = await visit();
    const usd = (amount_minor: string) => ({ amount_minor, currency: "USD" });
    const figures = {
      raised: usd("1234567890"),
      delivered: usd("710980"),
      beneficiaries: 123_456,
      average_days_to_cash: 12.5,
    };
    await page.route(/\/insights\/impact$/, (route) =>
      route.fulfill({
        json: {
          ...figures,
          countries: 5,
          fraud_loss_rate: 0.0123,
          smallest_group: 10,
          updated_at: "2026-12-25T06:00:00.000Z",
          by_country: [{ country: "KE", ...figures }],
        },
      }),
    );
    await page.goto(`${stack.site}/impact`);
    await page.getByText("Put into programmes").first().waitFor();
    for (const width of [320, 375, 640, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const spilling = await page
        .locator("dd")
        .evaluateAll((all) =>
          all.filter((dd) => dd.scrollWidth > dd.clientWidth).map((dd) => dd.textContent),
        );
      expect(spilling, `at ${String(width)} pixels`).toEqual([]);
      // Nor may a box grow past the page to hold its figure.
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(wide, `the page at ${String(width)} pixels`).toBeLessThanOrEqual(width);
    }
  });
});

describe("a donor", () => {
  it("signs in by email, gives, and takes the gift back", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/sign-in`);
    await checkAccess(page, "sign-in");
    const link = await signIn(page, "ana@example.org");
    await page.getByText("No gifts here yet").waitFor();
    await checkAccess(page, "giving-empty");
    expect(page.url()).toBe(`${stack.site}/giving`);

    await give(page, "currency=GBP&amount=20&country=UG");
    await page.getByRole("link", { name: "See your giving" }).click();
    await page.getByRole("link", { name: /GBP 20.00/ }).waitFor();
    await checkAccess(page, "giving");
    await page.getByRole("link", { name: /GBP 20.00/ }).click();
    await page.getByRole("button", { name: "Take this gift back" }).waitFor({ timeout: 20_000 });
    // Insights knows the gift, and that no programme has it yet (§10).
    await page.getByRole("heading", { name: "Where it went" }).waitFor({ timeout: 30_000 });
    await page.getByText("Your gift has not been put into a programme yet").waitFor();
    await checkAccess(page, "gift");
    const { refunds } = stack.paypal.moved;
    await page.getByRole("button", { name: "Take this gift back" }).click();
    await page.getByRole("button", { name: "Yes, return it" }).dblclick();
    await page.getByText("Returned to you").waitFor({ timeout: 40_000 });
    expect(stack.paypal.moved.refunds).toBe(refunds + 1);
    await vi.waitFor(
      async () => {
        const subjects = (await stack.emailsTo("ana@example.org")).map(({ subject }) => subject);
        expect(subjects.filter((subject) => subject.includes("refunded GBP 20.00"))).toHaveLength(
          1,
        );
      },
      { timeout: 30_000, interval: 300 },
    );

    // Still signed in after a reload, though the token was only in memory.
    const kept = await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
      ]),
    );
    expect(kept).not.toMatch(/eyJ|uplifta-donor/);
    await page.reload();
    await page.getByText("Returned to you").waitFor();

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("link", { name: "Sign in" }).waitFor();
    // The link was used, so it opens nothing.
    await page.goto("about:blank");
    await page.goto(link);
    await page.getByRole("button", { name: "Sign me in" }).click();
    await page.getByText("This link was used already").waitFor();
    await checkAccess(page, "sign-in-expired");
    complaints.splice(0, complaints.length, ...complaints.filter((c) => !c.includes("410")));
  });

  it("comes back from signing in to the monthly gift they had chosen, and stops it", async () => {
    const page = await visit({ viewport: PHONE });
    await page.goto(`${stack.site}/give?currency=GBP&amount=15&schedule=monthly&country=TZ`);
    await page.getByRole("link", { name: "Sign in and continue" }).click();
    await page.getByLabel("Your email address").fill("monthly@example.org");
    await page.getByRole("button", { name: "Email me a link" }).click();
    await page.getByRole("heading", { name: "Look in your inbox" }).waitFor();
    await page.goto("about:blank");
    await page.goto(await linkSentTo("monthly@example.org"));
    await checkAccess(page, "sign-in-confirm");
    await page.getByRole("button", { name: "Sign me in" }).click();
    await expect.poll(() => page.getByLabel("Amount in GBP").inputValue(), ON_PAGE).toBe("15");
    expect(await page.getByLabel("Email for your receipt").inputValue()).toBe(
      "monthly@example.org",
    );
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await enterCard(page);
    await page.getByRole("button", { name: "Give GBP 15.00" }).click();
    await page.getByRole("heading", { name: "Thank you" }).waitFor({ timeout: 40_000 });

    await page.getByRole("link", { name: "See your giving" }).click();
    await page.getByText("GBP 15.00 every month").waitFor();
    await checkAccess(page, "giving-monthly");
    await page.getByRole("button", { name: "Stop this gift" }).click();
    await checkAccess(page, "giving-stop");
    await page.getByRole("button", { name: "Yes, stop it" }).click();
    await page.getByText("Stopped").waitFor();
  });

  it("sees nobody else's gifts", async () => {
    const page = await visit();
    await signIn(page, "eve@example.org");
    await page.getByText("No gifts here yet").waitFor();
    const other = [...stack.paypal.orders.values()].find((order) => order.refunds.length > 0);
    await page.goto(`${stack.site}/giving/${other?.custom_id ?? ""}`);
    await page.getByText("We could not find this gift").waitFor();
    complaints.splice(0, complaints.length, ...complaints.filter((c) => !c.includes("404")));
  });
});

it("fits a phone 375 pixels wide, on every page a visitor can open", async () => {
  const page = await visit({ viewport: PHONE });
  for (const [path, name] of [
    ["/", "home"],
    ["/give", "give"],
    ["/sign-in", "sign-in"],
    ["/nowhere", "not-found"],
  ] as const) {
    await page.goto(stack.site + path);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await checkAccess(page, name);
  }
  await give(page, "currency=JPY&amount=3000");
  await checkAccess(page, "thank-you");
});

it("runs no script that is not ours or PayPal's, and tells other sites nothing", async () => {
  const page = await visit();
  const response = await page.goto(stack.site);
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toMatch(/script-src 'self' https:\/\/www\.paypal\.com[^;]*;/);
  expect(/script-src[^;]*/.exec(policy)?.[0]).not.toMatch(/unsafe|\*/);
  const ran = await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.injected = true";
    document.body.append(script);
    return "injected" in window;
  });
  expect(ran).toBe(false);
  expect(complaints.splice(0).join()).toContain("Content Security Policy");
});

it("stops someone who tests stolen cards, and still takes M-Pesa from their network", async () => {
  const send = async (path: string, body: object) => {
    const response = await fetch(`${stack.gateway}/api${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(body),
    });
    expect(response.status).toBeLessThan(300);
    return (await response.json()) as { donation_id: string; status: string };
  };
  const { captures } = stack.paypal.moved;
  const tries = await Promise.all(
    Array.from({ length: 20 }, async (_, n) => {
      const gift = await send("/donations", { amount: { amount_minor: "100", currency: "USD" } });
      stack.paypal.enterCard(gift.donation_id, {
        name: "CCREJECT-REFUSED",
        last_digits: String(9000 + n),
      });
      return (await send(`/donations/${gift.donation_id}/confirm`, {})).status;
    }),
  );
  const tried = tries.filter((status) => status === "processing").length;
  expect(tried).toBeLessThan(8);
  expect(tries.filter((status) => status === "failed")).toHaveLength(20 - tried);
  expect(stack.paypal.moved.captures).toBe(captures);

  const shillings = { amount: { amount_minor: "100000", currency: "KES" } };
  const { donation_id } = await send("/donations", shillings);
  const { status } = await send(`/donations/${donation_id}/confirm`, { phone: "254708374149" });
  expect(status).toBe("processing");
});

it("leaves no address, link, name or token in any service's log", () => {
  const logs = stack.logs();
  expect(logs).toContain("email settled");
  expect(logs).not.toMatch(/@example\.org|#link=|eyJ|uplifta-donor=|Dragomirek/);
  // Every gift was screened in time: risk-svc was really there.
  expect(logs).not.toContain("to be screened later");
});
