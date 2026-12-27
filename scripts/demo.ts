// npm run demo
//
// Walks through docs/demo-script.md in a real browser, against the stack on
// this machine, and records it. Every step waits for what it should lead to,
// so a demo that runs to its end has worked. Sandboxes and simulators only.
//
// Needs `npm run infra:up`, `npm run dev` and `npm run seed:demo`. M-Pesa is
// simulated too, unless PAYOUT_SANDBOXES=mpesa-ke is set here and for `npm run
// dev`, with `npm run tunnel` running (docs/demo-script.md).
//
// `npm run demo -- field people` plays only these chapters: gift, field, people,
// fraud, batch, recon, insights, audit.
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { uuidV7 } from "@uplifta/contracts";
import { chromium, type Browser, type Page } from "playwright";
import { VILLAGES } from "../services/registry-svc/seed/villages.ts";
import { oneTimeCode, signIn } from "./lib/keycloak.ts";

const CONNECT = "http://localhost:5171";
const ADMIN = "http://localhost:5172";
const FIELD = "http://localhost:5173";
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
      ...(method !== "GET" && { "idempotency-key": randomUUID() }),
      ...(body && { "content-type": "application/json" }),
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

/** Beside the phone, not over it. */
const BESIDE = "left:32px;top:200px;transform:none;max-width:340px;text-align:left";

/** What is happening, for whoever watches the recording. */
async function caption(page: Page, words: string): Promise<void> {
  say(words);
  // As text, because this file is checked as a script of Node's, without a document.
  await page.evaluate(`{
    const box = document.getElementById("demo-caption") ?? document.createElement("div");
    box.id = "demo-caption";
    box.textContent = ${JSON.stringify(words)};
    box.setAttribute("aria-hidden", "true");
    box.style.cssText = ${JSON.stringify(CAPTION + (page.url().startsWith(FIELD) ? `;${BESIDE}` : ""))};
    document.body.append(box);
  }`);
  // Time to read it, and to look at what it is about.
  await page.waitForTimeout(2000 + words.length * 45);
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
async function topUp(browser: Browser, programme: string, kenyanProgrammes: number): Promise<void> {
  const gift = 39_000n;
  for (let fund = await fundOf(programme); fund < FUND_BEFORE;) {
    if ((await poundsWaiting("country")) < gift) {
      const page = await browser.newPage({ locale: "en-GB" });
      await page.goto(`${CONNECT}/give?currency=GBP&amount=390&country=KE`);
      await page.getByRole("button", { name: "Continue to payment" }).click();
      await field(page, "name").fill("Other Donor", { timeout: 40_000 });
      await payByCard(page, "Give GBP 390.00");
      await page.close();
    }
    const before = fund;
    // It goes there by itself only if Kenya has one programme. Otherwise finance decides.
    fund = await until("a gift for Kenya to reach its programme", async () => {
      const now = await fundOf(programme);
      if (now > before) return now;
      if (kenyanProgrammes > 1 && (await poundsWaiting("country")) >= gift) {
        await allocatePounds(programme, gift, "Gifts for Kenya, to the families in Siaya");
      }
      return false;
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
  waiting: {
    restriction: { kind: string; country?: string };
    amount: { amount_minor: string; currency: string };
  }[];
}
/** Pounds that wait for finance: given for no place in particular, or for Kenya. */
const poundsWaiting = async (kind: "unrestricted" | "country") =>
  (await api<Waiting>("finance-maker", "GET", "/ledger/allocations/waiting")).waiting
    .filter(
      ({ restriction, amount }) =>
        restriction.kind === kind &&
        (kind === "unrestricted" || restriction.country === "KE") &&
        amount.currency === "GBP",
    )
    .reduce((sum, { amount }) => sum + BigInt(amount.amount_minor), 0n);

const allocatePounds = (programme: string, pence: bigint, reason: string) =>
  api("finance-maker", "POST", "/ledger/allocations", {
    allocation_id: uuidV7(),
    programme_id: programme,
    amount: { amount_minor: String(pence), currency: "GBP" },
    reason,
  });

const CHAPTERS = [
  "gift",
  "field",
  "people",
  "fraud",
  "batch",
  "recon",
  "insights",
  "audit",
] as const;
type Chapter = (typeof CHAPTERS)[number];

const mpesaIsReal = (process.env["PAYOUT_SANDBOXES"] ?? "").includes("mpesa-ke");
const siaya = VILLAGES.find(({ country }) => country === "KE");
/** People of the census whom the made-up ID register knows. */
const enrolledPeople = (siaya?.households ?? []).flatMap(({ fullName, enrollment }) =>
  enrollment === null ? [] : [{ fullName, ...enrollment }],
);
const anyone = () => {
  const found = enrolledPeople[randomInt(enrolledPeople.length)];
  if (found === undefined) throw new Error("the census has nobody");
  return found;
};

interface Person {
  beneficiary_id: string;
  status: string;
}
const lookUp = async (nationalId: string) =>
  (
    await api<{ beneficiaries: Person[] }>("verifier", "POST", "/beneficiaries/search", {
      country: "KE",
      kind: "national_id",
      value: nationalId,
    })
  ).beneficiaries;

/** The phone's own shape, in the middle of a wide picture. */
const PHONE = `if (location.origin === "${FIELD}") addEventListener("DOMContentLoaded", () => {
  // Not a <style>: the built app's security policy refuses those.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("html{background:#143d33}body{width:400px;min-height:100vh;margin:0 auto;}");
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
});`;

const activePhones = async () =>
  (
    await api<{ devices: { device_id: string; status: string }[] }>(
      "field-officer",
      "GET",
      "/devices",
    )
  ).devices
    .filter(({ status }) => status === "active")
    .map(({ device_id: id }) => id);

/** Counts and enrolls somebody without a network. They were enrolled before, elsewhere. */
async function goToTheField(page: Page, programme: string): Promise<string> {
  const person = anyone();
  const pin = "493817";
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const findPlace = async () => {
    await button("Find this place").click();
    await page.getByText("Found, within 8 metres").waitFor();
  };

  await page.goto(FIELD);
  await button("Sign in").click();
  await page.locator("#username").fill("field-officer");
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
  await page.locator("#otp").fill(await freshCode("field-officer"));
  await page.locator("#kc-login").click();
  await page.getByLabel("PIN", { exact: true }).fill(pin);
  await page.getByLabel("The same PIN again").fill(pin);
  await caption(page, "A field officer in Siaya. A PIN encrypts everything on the phone");
  await button("Start").click();
  await page.getByRole("heading", { name: PROGRAMME }).waitFor();

  await page.context().setOffline(true);
  await page.getByText("No network").first().waitFor();
  await caption(page, "There is no network in the village, and the work goes on");
  await page.locator(`a[href="/count/${programme}"]`).click();
  const canvas = page.getByRole("img", { name: "They sign here" });
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("nowhere to sign");
  await page.mouse.move(box.x + 30, box.y + 60);
  await page.mouse.down();
  for (const [x, y] of [
    [60, 20],
    [80, 70],
    [110, 25],
    [140, 65],
    [190, 40],
  ] as const) {
    await page.mouse.move(box.x + x, box.y + y, { steps: 8 });
  }
  await page.mouse.up();
  await caption(page, "Consent comes first: without it, no question is asked");
  await button("They agree").click();
  await page.getByLabel("Full name").fill(person.fullName);
  await page.getByLabel("How many people live here?").fill("5");
  await findPlace();
  await button("Save on this phone").click();
  await page.getByRole("link", { name: `Enroll: ${person.fullName}` }).click();
  await page.getByLabel("National ID number").fill(person.nationalId);
  await page.getByLabel("Date of birth").fill(person.dateOfBirth);
  await findPlace();
  await caption(page, "Counted and enrolled. What nobody here knows: this ID card came before");
  await button("Save on this phone").click();
  await page.getByRole("heading", { name: "My work" }).waitFor();

  await page.getByRole("link", { name: "Sync status" }).click();
  await caption(page, "Two records wait on the phone until there is a network again");
  await page.context().setOffline(false);
  const sync = button("Sync now");
  await until("the phone to send its records", async () => {
    if (await page.getByText("0 waiting").first().isVisible()) return true;
    if ((await sync.isVisible()) && (await sync.isEnabled())) await sync.click();
    return false;
  });
  await caption(page, "Back in town, both are sent");
  // Another person sits down at another machine.
  await page.context().clearCookies();
  return person.nationalId;
}

async function reveal(page: Page, what: string, why: string): Promise<void> {
  await page.getByRole("button", { name: `Reveal: ${what}` }).click();
  await page.getByLabel("Why do you need to see it?").fill(why);
  await page.getByRole("button", { name: "Reveal", exact: true }).click();
  await page.getByRole("button", { name: `Hide: ${what}` }).waitFor();
}

/** The duplicate is caught, and somebody else is verified. */
async function checkPeople(page: Page, sentAgain?: string): Promise<void> {
  if (sentAgain !== undefined) {
    const id = await until("the duplicate to be found", async () => {
      const caught: string[] = [];
      for (const { beneficiary_id: found, status } of await lookUp(sentAgain)) {
        if (status !== "flagged") continue;
        const { duplicates } = await api<{ duplicates: unknown[] }>(
          "verifier",
          "GET",
          `/beneficiaries/${found}/duplicates`,
        );
        if (duplicates.length > 0) caught.push(found);
      }
      // Ids are in order of time: the last is the one just sent.
      return caught.sort().at(-1) ?? false;
    });
    await enter(page, "verifier", `/registry/people/${id}`);
    await page.getByRole("table", { name: "Possible duplicates" }).scrollIntoViewIfNeeded();
    await caption(page, "The registry has found them already: the same ID card, enrolled before");
    await page
      .getByRole("link", { name: /^Compare/ })
      .first()
      .click();
    await page.getByRole("heading", { name: "Possible duplicate" }).waitFor();
    await caption(page, "Side by side, and still without a name: staff see tokens, not people");
    await page.goBack();
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await page.getByLabel("Why are they rejected?").fill("Enrolled before, with the same ID card");
    await page.getByRole("button", { name: "Reject", exact: true }).last().click();
    await page.getByText("Rejected").first().waitFor();
    await caption(page, "A person decides. Nobody is merged or rejected by a machine");
    await leave(page);
  }

  let next: { id: string; nationalId: string } | undefined;
  for (const { nationalId } of enrolledPeople) {
    const [found, ...more] = await lookUp(nationalId);
    if (found?.status === "enrolled" && more.length === 0) {
      next = { id: found.beneficiary_id, nationalId };
      break;
    }
  }
  if (next === undefined) {
    say("everybody in the census has been verified: nobody to show");
    return;
  }
  await enter(page, "verifier", `/registry/people/${next.id}`);
  await reveal(page, "Name", "Checking the name against the ID card");
  await caption(page, "To see a name takes a reason, and leaves a trace");
  await page.getByLabel("Number on the ID card").fill(next.nationalId);
  await caption(page, "The verifier reads the ID card. Whoever enrolled them may never do this");
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.getByText(/^Verified: now /).waitFor();
  await caption(page, "The ID register knows them, and the phone is in their name");
  await leave(page);
}

async function lookAtFraud(page: Page): Promise<void> {
  interface Case {
    case_id: string;
    status: string;
    score: number;
    subject: { type: string };
  }
  const worst = (await api<{ cases: Case[] }>("risk-analyst", "GET", "/risk/cases")).cases
    .filter(({ status, subject }) => status === "open" && subject.type === "officer")
    .sort((a, b) => b.score - a.score)[0];
  if (worst === undefined) {
    say("no fraud case about an officer is open: nothing to show");
    return;
  }
  await enter(page, "risk-analyst", "/verify");
  const cases = page.getByRole("table", { name: "Fraud cases" });
  await cases.waitFor();
  await cases.scrollIntoViewIfNeeded();
  await caption(page, "One officer has invented five families. Nobody told the platform");
  await cases.locator(`a[href$="${worst.case_id}"]`).click();
  await page.getByText("Why it was opened").waitFor();
  await caption(page, "It noticed: one phone, one spot, at night. A risk analyst decides");
  await leave(page);
}

async function payBatch(page: Page, programme: string, cycle: string): Promise<string> {
  await enter(page, "finance-maker", "/programmes");
  await page.getByRole("link", { name: PROGRAMME }).click();
  await caption(page, "Finance has allocated the £50 to the programme in Siaya, Kenya");
  await page.getByRole("link", { name: cycle }).click();
  await page.getByRole("button", { name: "Prepare batch" }).waitFor();
  await caption(page, "One person prepares a batch: KES 3,000 for each family that is approved");
  await page.getByRole("button", { name: "Prepare batch" }).click();
  await page.getByText("Waiting for approval", { exact: true }).waitFor();
  const batch = new URL(page.url()).pathname;
  await page.getByText("Somebody from finance who approves payments has to look at it.").waitFor();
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
  await caption(
    page,
    mpesaIsReal
      ? "M-Pesa through Safaricom's sandbox, Airtel through our simulator"
      : "Most by M-Pesa, the others by Airtel. Both are simulated here",
  );

  // Airtel takes each payment and never answers (§8.3).
  const unknown = page.getByRole("row").filter({ hasText: "Airtel Money Kenya" });
  await unknown.first().waitFor();
  // As many as are approved and not on hold: 30, unless somebody has held one.
  const allPaid = page.getByText(/\b(\d+) of \1 paid/).first();
  await allPaid.waitFor({ timeout: 5 * 60_000 });
  const paid = /(\d+) of/.exec((await allPaid.textContent()) ?? "")?.[1] ?? "";
  await page.getByText("Every payment was made and booked").waitFor({ timeout: 5 * 60_000 });
  await caption(page, `All ${paid} are paid and booked`);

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
  return batch;
}

/** The last day on which our simulated Airtel paid anybody, matched as each night does. */
async function reconcile(page: Page): Promise<void> {
  interface Matched {
    day: string;
    items: number;
    exceptions: number;
  }
  let last: Matched | undefined;
  for (let ago = 1; ago <= 14 && last === undefined; ago++) {
    const day = new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const path = `/recon/days/${TIMEOUT_RAIL}/${day}/match`;
    const matched = await api<Matched>("finance-maker", "POST", path);
    if (matched.items > 0) last = matched;
  }
  await enter(page, "finance-maker", "/pay/reconciliation");
  await page.getByRole("heading", { name: "Reconciliation", exact: true }).waitFor();
  await caption(page, "Each night, every provider's statement is held against our books");
  if (last === undefined) {
    await caption(page, "Today's payments follow tonight: a day is matched once it is over");
  } else {
    await page.getByLabel("Provider").selectOption({ label: "Airtel Money Kenya" });
    await page.getByLabel("Day", { exact: true }).fill(last.day);
    await page.getByRole("button", { name: "Match", exact: true }).click();
    await page.getByText(/ agree; /).waitFor();
    await page.getByText(/ agree; /).scrollIntoViewIfNeeded();
    // Payments from before recon-svc was built differ: it never heard the ledger on them.
    await caption(
      page,
      last.exceptions === 0
        ? "Statement, payments and ledger agree. A difference would open a case"
        : `${String(last.exceptions)} old payments it cannot find in our books. Each is a case, until a person explains it`,
    );
  }
  await leave(page);
}

async function lookAtInsights(page: Page): Promise<void> {
  await enter(page, "programme-manager", "/insights/programmes");
  await page.getByText("From census to cash").first().waitFor();
  await caption(page, "Insights: from census to cash, and how long it takes");
  await leave(page);
  await page.goto(`${CONNECT}/impact`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await caption(page, "What the public sees. Figures about fewer than ten families are hidden");
}

async function audit(page: Page, batch: string | undefined): Promise<void> {
  const record = batch === undefined ? "" : `?record=${batch.split("/").at(-1) ?? ""}`;
  await enter(page, "auditor", `/trace/audit${record}`);
  await caption(page, "An auditor sees who did what, and when");
  await page.getByRole("button", { name: "Check the chain" }).click();
  await page.getByText(/The chain is unbroken/).waitFor({ timeout: 120_000 });
  await caption(page, "The audit chain is unbroken: no row was touched");
}

async function main(): Promise<void> {
  mkdirSync(folder, { recursive: true });
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(CHAPTERS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new Error(`no such chapter: ${unknown.join(", ")}`);
  const plays = (chapter: Chapter) => asked.length === 0 || asked.includes(chapter);

  // Before the recording: a cycle nobody has been paid for, and a rail whose answers get lost.
  const { programmes } = await api<{
    programmes: { programme_id: string; name: string; country: string }[];
  }>("programme-manager", "GET", "/programmes");
  const programme = programmes.find(({ name }) => name === PROGRAMME)?.programme_id;
  if (programme === undefined) throw new Error("No demo programme: run `npm run seed:demo` first");
  const browser = await chromium.launch();
  const cycle = `Demo ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  if (plays("batch")) {
    const inKenya = programmes.filter(({ country }) => country === "KE").length;
    await topUp(browser, programme, inKenya);
    await api("programme-manager", "POST", `/programmes/${programme}/cycles`, {
      cycle_id: uuidV7(),
      name: cycle,
      amount: { amount_minor: "300000", currency: "KES" },
      pay_on: "2027-01-15",
    });
  }
  const { rails } = await api<{ rails: { rail: string; settings: Record<string, number> }[] }>(
    "admin",
    "GET",
    "/rail-simulator/settings",
  );
  const found = rails.find(({ rail }) => rail === TIMEOUT_RAIL)?.settings;
  if (found === undefined) throw new Error(`The simulator has no ${TIMEOUT_RAIL}`);
  // Not as found: a demo that was cut off has left them at 100.
  const normal = { ...found, lost_answers: 0, lost_callbacks: 0 };
  const before = await poundsWaiting("unrestricted");
  await api("admin", "PUT", `/rail-simulator/settings/${TIMEOUT_RAIL}`, {
    ...normal,
    lost_answers: 100,
    // Or the callback would tell us, and nobody had to ask.
    lost_callbacks: 100,
  });
  say(`ready: cycle "${cycle}"`);

  // An officer has three phones at most. This one is handed back at the end.
  const phonesBefore = plays("field") ? await activePhones() : [];

  const context = await browser.newContext({
    locale: "en-GB",
    viewport: SIZE,
    recordVideo: { dir: folder, size: SIZE },
    // In Siaya, as the phone finds it. Each run has a home of its own: three
    // families at one point would open a fraud case about our own officer.
    geolocation: {
      latitude: 0.0607 + (Math.random() - 0.5) / 500,
      longitude: 34.2881 + (Math.random() - 0.5) / 500,
      accuracy: 8,
    },
    permissions: ["geolocation"],
  });
  context.setDefaultTimeout(60_000);
  await context.addInitScript(PHONE);
  const page = await context.newPage();
  try {
    if (plays("gift")) {
      await give(page);
      // Booked from PayPal's news, which takes a moment.
      await until("the gift to reach the ledger", async () => {
        return (await poundsWaiting("unrestricted")) >= before + 5000n;
      });
      await allocatePounds(programme, 5000n, "Demo: the January payment in Siaya");
    }
    const sentAgain = plays("field") ? await goToTheField(page, programme) : undefined;
    if (plays("people")) await checkPeople(page, sentAgain);
    if (plays("fraud")) await lookAtFraud(page);
    const batch = plays("batch") ? await payBatch(page, programme, cycle) : undefined;
    if (plays("recon")) await reconcile(page);
    if (plays("insights")) await lookAtInsights(page);
    if (plays("audit")) await audit(page, batch);
  } catch (error) {
    const picture = join(folder, "stopped-here.png");
    await page.screenshot({ path: picture }).catch(() => undefined);
    say(`stopped; what was on the screen: ${picture}`);
    throw error;
  } finally {
    await context.close();
    await browser.close();
    await api("admin", "PUT", `/rail-simulator/settings/${TIMEOUT_RAIL}`, normal);
    if (plays("field")) {
      for (const id of (await activePhones()).filter((phone) => !phonesBefore.includes(phone))) {
        await api("field-officer", "POST", `/devices/${id}/revoke`, { reason: "The demo is over" });
      }
    }
  }
  const recording = join(
    folder,
    `demo-${asked.length === 0 ? "" : `${asked.join("-")}-`}${new Date().toISOString().slice(0, 10)}.webm`,
  );
  renameSync((await page.video()?.path()) ?? "", recording);
  say(`recorded: ${recording}`);
}

await main();
