// npm run demo
//
// Walks through docs/demo-script.md in a real browser, against the stack on
// this machine, and records it. Every step waits for what it should lead to,
// so a demo that runs to its end has worked. Sandboxes and simulators only.
//
// Needs `npm run infra:up`, `npm run dev`, `npm run seed:demo`, and for M-Pesa's
// sandbox `npm run tunnel` with PAYOUT_SANDBOXES=mpesa-ke (docs/demo-script.md).
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { uuidV7 } from "@uplifta/contracts";
import { chromium, type Browser, type Page } from "playwright";
import { oneTimeCode, signIn } from "./lib/keycloak.ts";

const CONNECT = "http://localhost:5171";
const ADMIN = "http://localhost:5172";
const GATEWAY = "http://127.0.0.1:4000";
const PROGRAMME = "Kenya – Siaya pilot";
const SIZE = { width: 1280, height: 800 };
/** PayPal's published test card. It belongs to nobody, and takes any later expiry. */
const CARD = "4005519200000004";
/**
 * Each donor has a card of their own, as in life: to risk-svc another expiry is
 * another card, and it takes ten gifts a day from one.
 */
const newExpiry = () => `${String(randomInt(1, 13)).padStart(2, "0")}${String(randomInt(28, 36))}`;
const TIMEOUT_RAIL = "airtel-ke";

const { DEMO_USER_PASSWORD: password = "", DEMO_USER_OTP_SECRET: otpSecret = "" } = process.env;
const folder = join(import.meta.dirname, "..", ".data", "demo");
const started = Date.now();
const say = (what: string) => {
  process.stdout.write(`${((Date.now() - started) / 1000).toFixed(0).padStart(5)} s  ${what}\n`);
};

/** A code works once, also between the API and the browser. */
const lastCode = new Map<string, string>();
async function freshCode(user: string): Promise<string> {
  // Nor one that runs out while it is typed: each is for half a minute.
  const leftMs = () => 30_000 - (Date.now() % 30_000);
  while (oneTimeCode(otpSecret) === lastCode.get(user) || leftMs() < 5000) await sleep(250);
  const code = oneTimeCode(otpSecret);
  lastCode.set(user, code);
  return code;
}

/** Signing in takes a new code each time, so a token is used while it lasts: five minutes. */
const tokens = new Map<string, { token: string; until: number }>();
async function tokenOf(user: string): Promise<string> {
  const kept = tokens.get(user);
  if (kept !== undefined && Date.now() < kept.until) return kept.token;
  await freshCode(user);
  const { access_token: token } = await signIn({
    issuer: "http://localhost:8180/realms/uplifta",
    client: "admin-web",
    redirectUri: `${ADMIN}/auth/callback`,
    username: user,
    password,
    otpSecret,
    waitForNextCode: true,
  });
  lastCode.set(user, oneTimeCode(otpSecret));
  tokens.set(user, { token, until: Date.now() + 4 * 60_000 });
  return token;
}

async function api<T>(user: string, method: string, path: string, body?: object): Promise<T> {
  const token = await tokenOf(user);
  const response = await fetch(`${GATEWAY}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body && { "content-type": "application/json", "idempotency-key": randomUUID() }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const answer = (await response.json()) as T & { code?: string };
  if (!response.ok) {
    throw new Error(`${method} ${path}: ${String(response.status)} ${answer.code ?? ""}`);
  }
  return answer;
}

const CAPTION =
  // Below the line that says it is a demonstration.
  "position:fixed;left:50%;top:44px;transform:translateX(-50%);z-index:99999;max-width:80%;" +
  "padding:12px 20px;border-radius:8px;background:rgba(17,24,39,.92);color:white;" +
  "font:600 18px/1.4 system-ui;text-align:center;pointer-events:none";

/** What is happening, for whoever watches the recording. */
async function caption(page: Page, words: string): Promise<void> {
  say(words);
  // As text, because this file is checked as a script of Node's, without a document.
  await page.evaluate(`{
    const box = document.getElementById("demo-caption") ?? document.createElement("div");
    box.id = "demo-caption";
    box.textContent = ${JSON.stringify(words)};
    box.setAttribute("aria-hidden", "true");
    box.style.cssText = ${JSON.stringify(CAPTION)};
    document.body.append(box);
  }`);
  await page.waitForTimeout(2500);
}

async function enter(page: Page, user: string, path: string): Promise<void> {
  await page.goto(ADMIN + path);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator("#username").fill(user);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
  await page.locator("#otp").fill(await freshCode(user));
  await page.locator("#kc-login").click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
}
async function leave(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Sign in" }).waitFor();
}

const field = (page: Page, kind: string) =>
  page
    .frameLocator(`iframe[name*="__paypal_card_${kind}_field__"]`)
    .locator("input:visible")
    .first();
/** At a person's speed: typed faster, PayPal's fields lose digits. */
async function type(page: Page, kind: string, what: string): Promise<void> {
  await field(page, kind).click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(300);
  await field(page, kind).pressSequentially(what, { delay: 80 });
}

/**
 * PayPal's fields now and then refuse a good card, or have lost a digit. The
 * page says so, nothing was taken, and the donor types it again.
 */
async function payByCard(page: Page, button: string): Promise<void> {
  const thanks = page.getByRole("heading", { name: "Thank you" });
  const refused = page.getByText(
    /PayPal could not take these card details|Check the card details: something is missing or not right\./,
  );
  const declined = page.getByRole("heading", { name: "The payment did not go through" });
  const expiry = newExpiry();
  for (let attempt = 1; ; attempt++) {
    await type(page, "number", CARD);
    await type(page, "expiry", expiry);
    await type(page, "cvv", "123");
    await page.getByRole("button", { name: button }).click();
    // What it said about the last try goes as soon as this one starts.
    await thanks.or(refused).or(declined).first().waitFor({ timeout: 90_000 });
    if (await thanks.isVisible()) return;
    if (await declined.isVisible()) throw new Error("the gift was declined; see risk-svc");
    if (attempt === 3) throw new Error("PayPal's fields refused the test card three times");
    say("PayPal's fields refused the card; typing it again");
  }
}

async function give(page: Page): Promise<void> {
  await page.goto(CONNECT);
  await caption(page, "A donor in Britain gives £50, where it is needed most");
  await page.getByText("GBP 50.00").click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Email for your receipt").fill(`donor-${String(Date.now())}@example.org`);
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await field(page, "name").fill("Demo Donor", { timeout: 40_000 });
  await caption(page, "The card goes to PayPal's sandbox, and never reaches Uplifta");
  await payByCard(page, "Give GBP 50.00");
  await caption(page, "PayPal has taken the gift, and the receipt is on its way");
}

const fundOf = async (programme: string): Promise<bigint> => {
  const { balances } = await api<{ balances: { amount_minor: string }[] }>(
    "finance-maker",
    "GET",
    `/ledger/accounts/programme_fund:${programme}`,
  );
  return BigInt(balances[0]?.amount_minor ?? "0");
};
/** A batch takes $690.98, of which the £50 pays $64.10. */
const FUND_BEFORE = 62_700n;

/** What other donors gave. Below £400, so that their bank need not ask them. */
async function topUp(browser: Browser, programme: string): Promise<void> {
  for (let fund = await fundOf(programme); fund < FUND_BEFORE;) {
    const page = await browser.newPage({ locale: "en-GB" });
    await page.goto(`${CONNECT}/give?currency=GBP&amount=390&country=KE`);
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await field(page, "name").fill("Other Donor", { timeout: 40_000 });
    await payByCard(page, "Give GBP 390.00");
    await page.close();
    const before = fund;
    fund = await until("a gift for Kenya to reach its programme", async () => {
      const now = await fundOf(programme);
      return now > before && now;
    });
    say(`other donors gave £390: the fund holds ${String(fund)} US cents`);
  }
}

async function until<T>(what: string, look: () => Promise<T | false>): Promise<T> {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const found = await look();
    if (found !== false) return found;
    await sleep(1000);
  }
  throw new Error(`waited too long for ${what}`);
}

interface Waiting {
  waiting: { restriction: { kind: string }; amount: { amount_minor: string; currency: string } }[];
}
const unrestrictedPounds = async () =>
  (await api<Waiting>("finance-maker", "GET", "/ledger/allocations/waiting")).waiting
    .filter(
      ({ restriction, amount }) => restriction.kind === "unrestricted" && amount.currency === "GBP",
    )
    .reduce((sum, { amount }) => sum + BigInt(amount.amount_minor), 0n);

async function main(): Promise<void> {
  mkdirSync(folder, { recursive: true });

  // Before the recording: a cycle nobody has been paid for, and a rail whose answers get lost.
  const { programmes } = await api<{ programmes: { programme_id: string; name: string }[] }>(
    "programme-manager",
    "GET",
    "/programmes",
  );
  const programme = programmes.find(({ name }) => name === PROGRAMME)?.programme_id;
  if (programme === undefined) throw new Error("No demo programme: run `npm run seed:demo` first");
  const browser = await chromium.launch();
  await topUp(browser, programme);
  const cycle = `Demo ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  await api("programme-manager", "POST", `/programmes/${programme}/cycles`, {
    cycle_id: uuidV7(),
    name: cycle,
    amount: { amount_minor: "300000", currency: "KES" },
    pay_on: "2027-01-15",
  });
  const { rails } = await api<{ rails: { rail: string; settings: Record<string, number> }[] }>(
    "admin",
    "GET",
    "/rail-simulator/settings",
  );
  const normal = rails.find(({ rail }) => rail === TIMEOUT_RAIL)?.settings;
  if (normal === undefined) throw new Error(`The simulator has no ${TIMEOUT_RAIL}`);
  const before = await unrestrictedPounds();
  await api("admin", "PUT", `/rail-simulator/settings/${TIMEOUT_RAIL}`, {
    ...normal,
    lost_answers: 100,
    // Or the callback would tell us, and nobody had to ask.
    lost_callbacks: 100,
  });
  say(`ready: cycle "${cycle}"`);

  const context = await browser.newContext({
    locale: "en-GB",
    viewport: SIZE,
    recordVideo: { dir: folder, size: SIZE },
  });
  context.setDefaultTimeout(60_000);
  const page = await context.newPage();
  try {
    await give(page);

    // Booked from PayPal's news, which takes a moment.
    await until("the gift to reach the ledger", async () => {
      return (await unrestrictedPounds()) >= before + 5000n;
    });
    await api("finance-maker", "POST", "/ledger/allocations", {
      allocation_id: uuidV7(),
      programme_id: programme,
      amount: { amount_minor: "5000", currency: "GBP" },
      reason: "Demo: the January payment in Siaya",
    });

    await enter(page, "finance-maker", "/programmes");
    await page.getByRole("link", { name: PROGRAMME }).click();
    await caption(page, "Finance has allocated the £50 to the programme in Siaya, Kenya");
    await page.getByRole("link", { name: cycle }).click();
    await page.getByRole("button", { name: "Prepare batch" }).waitFor();
    await caption(page, "One person prepares a batch: 30 families, KES 3,000 each");
    await page.getByRole("button", { name: "Prepare batch" }).click();
    await page.getByText("Waiting for approval", { exact: true }).waitFor();
    const batch = new URL(page.url()).pathname;
    await page
      .getByText("Somebody from finance who approves payments has to look at it.")
      .waitFor();
    await caption(page, "Whoever prepared it cannot approve it");
    await leave(page);

    for (const [approver, words] of [
      ["finance-approver", "Above $600 it takes two others. The first approves"],
      ["finance-approver-2", "And the second. Only now does money move"],
    ] as const) {
      await enter(page, approver, batch);
      const button = page.getByRole("button", { name: "Approve batch" });
      await button.waitFor();
      await caption(page, words);
      await button.click();
      await button.waitFor({ state: "detached" });
      if (approver === "finance-approver") await leave(page);
    }
    await caption(page, "M-Pesa through Safaricom's sandbox, Airtel through our simulator");

    // Airtel takes each payment and never answers (§8.3).
    const unknown = page.getByRole("row").filter({ hasText: "Airtel Money Kenya" });
    await unknown.first().waitFor();
    await page.getByText("30 of 30 paid").waitFor({ timeout: 15 * 60_000 });
    await page.getByText("Every payment was made and booked").waitFor({ timeout: 5 * 60_000 });
    await caption(page, "All 30 are paid and booked");

    await unknown
      .first()
      .getByRole("link", { name: /^Payment / })
      .click();
    await page.getByText("Every attempt").waitFor();
    await page.getByText("Paid and booked", { exact: true }).waitFor();
    const payment = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    const { attempts } = await api<{ attempts: { status: string; asks: number }[] }>(
      "finance-maker",
      "GET",
      `/payout-transfers/${payment}`,
    );
    const [only, ...more] = attempts;
    if (more.length > 0 || only?.status !== "confirmed" || only.asks < 1) {
      throw new Error(`not one attempt that was asked about and paid: ${JSON.stringify(attempts)}`);
    }
    await caption(
      page,
      "Airtel took the money and never answered. Uplifta asked before paying again: one attempt, one payment",
    );
    await leave(page);

    await enter(page, "auditor", `/trace/audit?record=${batch.split("/").at(-1) ?? ""}`);
    await caption(page, "An auditor sees who did what, and when");
    await page.getByRole("button", { name: "Check the chain" }).click();
    await page.getByText(/The chain is unbroken/).waitFor({ timeout: 120_000 });
    await caption(page, "The audit chain is unbroken: no row was touched");
  } finally {
    await context.close();
    await browser.close();
    await api("admin", "PUT", `/rail-simulator/settings/${TIMEOUT_RAIL}`, normal);
  }
  const recording = join(folder, `demo-${new Date().toISOString().slice(0, 10)}.webm`);
  renameSync((await page.video()?.path()) ?? "", recording);
  say(`recorded: ${recording}`);
}

await main();
