// What staff do in Admin, in a real browser, against the real services: a
// batch from its preparation to the last payment, a payment that needs two
// people, the kill switches, and what an auditor sees of it all.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type axeCore from "axe-core";
import { createPool } from "@uplifta/db";
import { generateKeyPairSync, sign } from "node:crypto";
import { cellToLatLng, gridDisk, latLngToCell } from "h3-js";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { DEMO } from "../../../services/registry-svc/seed/people.ts";
import { STATEMENT } from "../../field-app/src/text.ts";
import { signedText } from "../../../services/registry-svc/src/agents.ts";
import type { Dashboard } from "../src/api.ts";
import { newId } from "../src/ids.ts";
import { phoneOf } from "./phone.ts";
import { callbackSecret } from "../../../services/notify-svc/src/channel.ts";
import { CALLBACK_SECRET, USERS, startStack, type Stack, type UserName } from "./stack.ts";

type Axe = typeof axeCore;
const PHONE = { width: 375, height: 740 };
const DESK = { width: 1280, height: 900 };
const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
/** Set SCREENSHOTS to a folder to look at every page. */
const pictures = process.env["SCREENSHOTS"];
const KENYA = "Kenya – Siaya pilot";
const MALAWI = "Malawi – Emergency response";
const shortId = (id: string) => id.slice(-8);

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
/** The test made these on purpose. */
const expected = (what: string) => {
  complaints.splice(0, complaints.length, ...complaints.filter((c) => !c.includes(what)));
};

async function visit(viewport = DESK): Promise<Page> {
  const context = await browser.newContext({ locale: "en-GB", reducedMotion: "reduce", viewport });
  contexts.push(context);
  const page = await context.newPage();
  page.on("pageerror", (error) => complaints.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") {
      complaints.push(`${message.text()} ${message.location().url}`);
    }
  });
  return page;
}
async function signIn(page: Page, user: UserName, path = "/"): Promise<Page> {
  await page.goto(stack.site + path);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: user, exact: true }).click();
  await page.getByRole("button", { name: "Sign out" }).waitFor();
  return page;
}
const enter = async (user: UserName, path = "/", viewport = DESK) =>
  signIn(await visit(viewport), user, path);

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

/** Calls the API as this user, past the app: what the services say whatever it shows. */
async function ask(user: UserName, method: string, path: string, body?: object) {
  const token = await stack.signIn.auth.userToken(USERS[user]);
  const response = await fetch(`${stack.site}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined
        ? {}
        : { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function prepare(page: Page, programme: string): Promise<string> {
  await page.getByRole("link", { name: "Payout batches" }).first().click();
  await page.getByRole("link", { name: "New batch" }).click();
  await page.getByLabel("Programme").selectOption({ label: programme });
  await page.getByLabel("Cycle").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Prepare batch" }).dblclick();
  await page.getByRole("heading", { name: /^Batch / }).waitFor();
  await page.getByText("Waiting for approval", { exact: true }).waitFor({ timeout: 30_000 });
  return page.url().split("/").at(-1) ?? "";
}
const approveButton = (page: Page) => page.getByRole("button", { name: "Approve batch" });

/** Kenya's batch, which the first journey makes and the auditor then looks at. */
let kenya = "";

describe("a payout batch", () => {
  it("is prepared by one person, approved by two others, and paid while they watch", async () => {
    const maker = await enter("maker");
    await maker.getByRole("link", { name: "Programmes" }).first().click();
    await checkAccess(maker, "programmes");
    await maker.getByRole("link", { name: KENYA }).click();
    await maker.getByText("USD 2,000.00").waitFor();
    await checkAccess(maker, "programme");
    await maker.getByRole("link", { name: /^New batch/ }).click();
    await maker.getByText("KES 90,000.00").waitFor();
    await checkAccess(maker, "new-batch");
    // Twice in a row is still one batch.
    await maker.getByRole("button", { name: "Prepare batch" }).dblclick();
    await maker.getByText("Waiting for approval", { exact: true }).waitFor({ timeout: 30_000 });
    kenya = maker.url().split("/").at(-1) ?? "";
    expect((await ask("maker", "GET", "/payout-batches")).body["batches"]).toHaveLength(1);
    await maker.getByText("0 of 2").waitFor();
    expect(await approveButton(maker).count()).toBe(0);
    await checkAccess(maker, "batch-waiting");
    // From here on nobody touches the maker's page.
    const seen = new Set<string>();
    const watch = async () => {
      seen.add(await maker.locator("main [role=status]").first().innerText());
    };

    const approver = await enter("approver");
    await approver.getByRole("link", { name: /Open.*waiting for approval/ }).click();
    await approver.getByRole("link", { name: `Batch ${shortId(kenya)}` }).click();
    await approver.getByText("30 people KES 90,000.00 in all, USD 690.98").waitFor();
    await checkAccess(approver, "batch-to-approve");
    await approveButton(approver).dblclick();
    await approver.getByText("You have approved this batch").waitFor();
    await maker.getByText("1 of 2").waitFor();
    await watch();

    const second = await enter("second", `/pay/batches/${kenya}`);
    await approveButton(second).click();
    await expect
      .poll(
        async () => {
          await watch();
          return maker.getByText("30 of 30 paid").count();
        },
        { timeout: 90_000, interval: 150 },
      )
      .toBe(1);
    await maker.getByText("Every payment was made and booked").waitFor({ timeout: 60_000 });
    await watch();
    expect([...seen]).toEqual(expect.arrayContaining(["Waiting for approval", "Being paid"]));
    expect(seen).toContain("Completed");
    await checkAccess(maker, "batch-completed");

    await maker
      .getByRole("link", { name: /^Payment / })
      .first()
      .click();
    await maker.getByText("Every attempt").waitFor();
    await maker.getByText("Paid and booked").waitFor();
    await checkAccess(maker, "payment");
  });

  it("cannot be approved by whoever prepared it, in the app or past it", async () => {
    const page = await enter("both");
    const id = await prepare(page, MALAWI);
    await page.getByText("You prepared this batch, so somebody else must approve it.").waitFor();
    expect(await approveButton(page).count()).toBe(0);

    const { body: batch } = await ask("both", "GET", `/payout-batches/${id}`);
    const approval = { version: batch["version"] };
    const approve = (user: UserName) =>
      ask(user, "POST", `/payout-batches/${id}/approve`, approval);
    expect(await approve("both")).toMatchObject({ status: 403, body: { code: "own_batch" } });
    // Nor by somebody who only prepares, or runs the platform.
    expect((await approve("maker")).status).toBe(403);
    expect((await approve("admin")).status).toBe(403);
    const { body: after } = await ask("both", "GET", `/payout-batches/${id}`);
    expect(after).toMatchObject({ status: "risk_screened", approvals: [] });

    // The same role lets them approve what somebody else prepared: the button is there for others.
    const other = await enter("approver", `/pay/batches/${id}`);
    await approveButton(other).waitFor();
    await page.getByRole("button", { name: "Cancel batch" }).click();
    await page.getByLabel("Why is it cancelled?").fill("Prepared twice");
    await checkAccess(page, "batch-cancel");
    await page.getByRole("button", { name: "Cancel batch" }).click();
    await page.getByText("Nobody was paid").waitFor();
    await other.getByText("Nobody was paid").waitFor();
  });

  it("is prepared once when the answer is lost and they try again", async () => {
    const page = await enter("maker", "/pay/batches/new");
    await page.getByLabel("Programme").selectOption({ label: MALAWI });
    await page.getByLabel("Cycle").selectOption({ index: 1 });
    const many = async () =>
      ((await ask("maker", "GET", "/payout-batches")).body["batches"] as unknown[]).length;
    const before = await many();
    await page.route(
      /\/api\/payout-batches$/,
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Prepare batch" }).click();
    await page.getByText("Trying again is safe").waitFor();
    expect(await many()).toBe(before + 1);
    await page.getByRole("button", { name: "Prepare batch" }).click();
    await page.getByRole("heading", { name: /^Batch / }).waitFor();
    expect(await many()).toBe(before + 1);
    expected("ERR_FAILED");

    await page.getByRole("button", { name: "Cancel batch" }).click();
    await page.getByLabel("Why is it cancelled?").fill("Only a test");
    await page.getByRole("button", { name: "Cancel batch" }).click();
    await page.getByText("Nobody was paid").waitFor();
  });
});

describe("payments that do not go by themselves", () => {
  it("wait while they are stopped, and need two people when the outcome is odd", async () => {
    // TNM knows none of the numbers: no reason to try again by itself.
    const settings = async () =>
      (
        (await ask("admin", "GET", "/rail-simulator/settings")).body["rails"] as {
          rail: string;
          settings: object;
        }[]
      ).find(({ rail }) => rail === "mpamba-mw")?.settings;
    const normal = await settings();
    expect(normal).toBeDefined();
    const set = (changed: object) =>
      ask("admin", "PUT", "/rail-simulator/settings/mpamba-mw", { ...normal, ...changed });
    expect((await set({ unknown_accounts: 100 })).status).toBe(200);

    const admin = await enter("admin", "/pay/stops");
    await admin.getByText("Nothing is stopped").waitFor();
    await admin.getByLabel("Stop what").selectOption("country");
    await admin.getByLabel("Which one").selectOption("Malawi");
    await admin.getByLabel("Why?").fill("Reports of fraud in Nsanje");
    await admin.getByRole("button", { name: "Stop payments now" }).click();
    await admin.getByRole("rowheader", { name: "Malawi" }).waitFor();
    await checkAccess(admin, "stops");
    // Stopping is for many, letting go on is not.
    expect(await admin.getByRole("button", { name: "Let payments go on" }).count()).toBe(0);

    const maker = await enter("maker");
    const id = await prepare(maker, MALAWI);
    const approver = await enter("approver", `/pay/batches/${id}`);
    await approveButton(approver).click();
    await maker.getByText("0 of 20 paid").waitFor();
    await maker.getByText("Being paid").first().waitFor({ timeout: 30_000 });
    await maker.waitForTimeout(3000);
    await maker.getByText("0 of 20 paid").waitFor();

    await approver.getByRole("link", { name: "Kill switches" }).first().click();
    await approver.getByRole("button", { name: "Let payments go on" }).click();
    await approver.getByLabel("Why can they go on?").fill("It was a false alarm");
    await approver.getByRole("button", { name: "Let payments go on" }).click();
    await approver.getByText("Nothing is stopped").waitFor();
    await maker.getByText("10 of 20 paid").waitFor({ timeout: 60_000 });

    await maker.getByRole("link", { name: "Needs a person" }).first().click();
    await expect
      .poll(() => maker.getByRole("link", { name: /^Payment / }).count(), { timeout: 60_000 })
      .toBe(10);
    await checkAccess(maker, "reviews");
    await maker
      .getByRole("link", { name: /^Payment / })
      .first()
      .click();
    await maker.getByRole("heading", { name: "What happened to this payment?" }).waitFor();
    await checkAccess(maker, "payment-review");
    const payment = maker.url();
    await maker.getByLabel(/Not paid: pay again/).check();
    await maker.getByLabel("How do you know?").fill("The provider has registered the number");
    await maker.getByRole("button", { name: "Propose" }).click();
    await maker.getByText("Waiting for a second person").waitFor();
    await maker.getByText("You proposed this, so somebody else must agree.").waitFor();
    expect(await maker.getByRole("button", { name: "Agree" }).count()).toBe(0);
    await checkAccess(maker, "payment-proposed");

    expect((await set({})).status).toBe(200);
    await approver.goto(payment);
    await approver.getByRole("button", { name: "Agree" }).click();
    await approver.getByText("Paid and booked").waitFor({ timeout: 60_000 });
    expect(await approver.getByRole("table").getByRole("rowheader").count()).toBe(2);
    await checkAccess(approver, "payment-resolved");
  });
});

describe("an auditor", () => {
  it("follows a batch through the trail and the ledger", async () => {
    const page = await enter("auditor", `/trace/audit?record=${kenya}`);
    const did = page.locator("tbody tr td:nth-child(4)");
    await expect
      .poll(
        // What risk-svc says comes by another way, so its place among these varies.
        async () => (await did.allInnerTexts()).filter((what) => !what.includes("risk decided")),
        { timeout: 30_000 },
      )
      .toEqual([
        "Payout batch completed",
        "Payout batch dispatching",
        "Payout batch funded",
        "Payout batch approved",
        "Payout batch approval given",
        "Payout batch approval given",
        "Payout batch risk screened",
        "Payout batch created",
      ]);
    await page
      .getByRole("link", { name: shortId(USERS.maker.id) })
      .first()
      .waitFor();
    await checkAccess(page, "trail");

    await page.getByRole("link", { name: "Ledger" }).first().click();
    await page.getByRole("link", { name: `Programme fund, ${KENYA}` }).waitFor();
    await checkAccess(page, "ledger");
    await page.getByRole("link", { name: `Programme fund, ${KENYA}` }).click();
    await page.getByText("USD 690.98").first().waitFor();
    await checkAccess(page, "statement");
    await page.getByRole("link", { name: "Funds reserved" }).click();
    await page.getByRole("heading", { name: /^Entry / }).waitFor();
    await page.getByRole("link", { name: `Reserved for payouts, ${KENYA}` }).waitFor();
    await checkAccess(page, "entry");
    await page.getByRole("link", { name: "Open the batch" }).click();
    await page.getByRole("heading", { name: `Batch ${shortId(kenya)}` }).waitFor();
    // They look and change nothing.
    expect(await page.getByRole("button", { name: /Approve|Cancel|Ask/ }).count()).toBe(0);
  });

  it("checks the chain, and is told which row somebody changed", async () => {
    const page = await enter("auditor", "/trace/audit");
    await page.getByRole("button", { name: "Check the chain" }).click();
    await page.getByText(/The chain is unbroken\. Checked: [\d,]+ rows/).waitFor();
    await checkAccess(page, "trail-intact");

    // Somebody with the database's owner account, who switches its protection off.
    const owner = createPool({
      url: stack.services.databaseOf("audit-svc", "owner"),
      applicationName: "a forger",
    });
    const change = async (reason: string) => {
      await owner.query("ALTER TABLE audit_events DISABLE TRIGGER append_only");
      await owner.query("UPDATE audit_events SET reason = $1 WHERE seq = 5", [reason]);
      await owner.query("ALTER TABLE audit_events ENABLE TRIGGER append_only");
    };
    await change("nothing to see here");
    await owner.end();
    await page.getByRole("button", { name: "Check the chain" }).click();
    await page.getByText("The chain is broken at row 5.").waitFor();
    await checkAccess(page, "trail-broken");
  });
});

/** What somebody did, as the audit trail has it once it has heard. */
async function trailOf(user: UserName, until: (actions: string[]) => boolean): Promise<string[]> {
  let actions: string[] = [];
  await expect
    .poll(
      async () => {
        const { body } = await ask(
          "auditor",
          "GET",
          `/audit/events?actor_id=${USERS[user].id}&limit=200`,
        );
        actions = (body["events"] as { action: string }[]).map(({ action }) => action);
        return until(actions);
      },
      { timeout: 30_000, interval: 500 },
    )
    .toBe(true);
  return actions;
}

/** A list, or what is shown when it is empty instead. */
const list = (page: Page, caption: string, empty: string) =>
  page
    .getByRole("table", { name: caption })
    .or(page.getByText(empty, { exact: true }))
    .waitFor();

describe("know your beneficiary", () => {
  // Siaya's 32nd person is enrolled and waits for a second person (seed/people.ts).
  const ID = "990000032";
  const NAME = "Ochieng Okoth";
  const reveal = async (page: Page, field: string, reason: string) => {
    await page.getByRole("button", { name: `Reveal: ${field}` }).click();
    await page.getByLabel("Why do you need to see it?").fill(reason);
    await page.getByRole("button", { name: "Reveal", exact: true }).click();
  };

  it("is found by ID, revealed with a reason, verified by another, and all of it audited", async () => {
    const page = await enter("verifier", "/registry");
    await page.getByRole("table", { name: "People in this programme" }).waitFor();
    await checkAccess(page, "registry");
    await page.getByLabel("Number", { exact: true }).selectOption("national_id");
    await page.getByLabel("The number").fill(ID);
    await page.getByRole("button", { name: "Find" }).click();
    const found = page.getByRole("table", { name: "Found" });
    await found.getByRole("row").nth(1).waitFor();
    // The number is not kept in the form once it has been asked.
    expect(await page.getByLabel("The number").inputValue()).toBe("");
    await found.getByRole("link").click();
    await page.getByRole("heading", { name: /^Beneficiary / }).waitFor();
    await list(page, "History", "Nothing has happened since the record was made.");
    await checkAccess(page, "person");

    // Hidden until asked for, then on this page only.
    expect(await page.getByText(NAME).count()).toBe(0);
    await reveal(page, "Name", "Checking the name against the card");
    await page.getByText(NAME, { exact: true }).waitFor();
    await reveal(page, "National ID", "Checking the card number");
    await page.getByText(ID, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Hide: Name" }).click();
    expect(await page.getByText(NAME).count()).toBe(0);

    await page.getByLabel("Number on the ID card").fill(ID);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.getByText(/^Verified: now /).waitFor();
    await page.getByRole("table", { name: "History" }).getByText("Verified").first().waitFor();
    await page.reload();
    await page.getByRole("heading", { name: /^Beneficiary / }).waitFor();
    expect(await page.getByText(NAME).count()).toBe(0);
    expect(await page.getByText(ID, { exact: true }).count()).toBe(0);

    // Every reveal is in the trail, and the search, without the number.
    const actions = await trailOf(
      "verifier",
      (seen) =>
        seen.filter((action) => action === "vault.detokenised").length === 2 &&
        seen.includes("beneficiary.searched") &&
        seen.includes("beneficiary.verified"),
    );
    expect(actions.filter((action) => action === "vault.detokenised")).toHaveLength(2);
    const { body } = await ask(
      "auditor",
      "GET",
      `/audit/events?actor_id=${USERS.verifier.id}&limit=200`,
    );
    expect(JSON.stringify(body)).not.toContain(ID);
    expect(JSON.stringify(body)).not.toContain(NAME);
  });

  it("shows each role only what it may reveal, and nothing to those who may not", async () => {
    const person = DEMO[0]?.people[31]?.id ?? "";
    const officer = await enter("officer", `/registry/people/${person}`);
    await officer.getByRole("heading", { name: "Personal details" }).waitFor();
    await officer.getByRole("button", { name: "Reveal: Name" }).waitFor();
    expect(await officer.getByRole("button", { name: "Reveal: National ID" }).count()).toBe(0);
    expect(await officer.getByRole("heading", { name: "Photos and consent" }).count()).toBe(0);

    const manager = await enter("manager", `/registry/people/${person}`);
    await list(manager, "History", "Nothing has happened since the record was made.");
    expect(await manager.getByRole("heading", { name: "Personal details" }).count()).toBe(0);
    // Past the app, the vault says no too.
    const tokens = await ask("verifier", "GET", `/beneficiaries/${person}/tokens`);
    const name = tokens.body["full_name"] as string;
    const refused = await ask("manager", "POST", `/vault/tokens/${name}/detokenise`, {
      reason: "Just looking",
    });
    expect(refused).toMatchObject({ status: 403, body: { code: "forbidden" } });
  });

  it("is worked on in Verify: the queue, the calls, the held records and the cases", async () => {
    const verifier = await enter("verifier", "/verify");
    await list(verifier, "Waiting for you to verify", "Nobody is waiting for you");
    await list(verifier, "Call them back", "Nobody to call");
    await list(verifier, "Records the phones could not apply", "No records are waiting");
    await checkAccess(verifier, "verify");

    const risk = await enter("risk", "/verify");
    await list(risk, "Fraud cases", "No open cases");
    await list(risk, "Call them back", "Nobody to call");
    expect(await risk.getByText("Nobody is waiting for you").count()).toBe(0);
    await checkAccess(risk, "verify-risk");
  });
});

describe("a programme", () => {
  it("shows its areas as cells and its rules, which its manager changes with a reason", async () => {
    const programme = DEMO[0]?.programme.id ?? "";
    const cells = gridDisk(latLngToCell(0.0617, 34.2422, 7), 2);
    const area = await ask("manager", "POST", `/programmes/${programme}/areas`, {
      area_id: newId(),
      name: "Siaya town",
      cells,
    });
    expect([200, 201]).toContain(area.status);

    const page = await enter("manager", `/programmes/${programme}`);
    await page.getByRole("img", { name: /^The target areas: .*Siaya town/ }).waitFor();
    await page.getByText(`${String(cells.length)} cells`).waitFor();
    await page.getByText("In use: version 1").waitFor();
    await checkAccess(page, "programme-areas");
    await page.getByLabel("Counted before the programme was announced").uncheck();
    await page.getByLabel("Why do the rules change?").fill("Late arrivals are as poor as the rest");
    await page.getByRole("button", { name: "Save the rules" }).click();
    await page.getByText("In use: version 2").waitFor();
    await page.getByText("Earlier versions").waitFor();

    // Finance sees the programme, not its people's rules or areas.
    const maker = await enter("maker", `/programmes/${programme}`);
    await maker.getByRole("table", { name: "Payment cycles" }).waitFor();
    expect(await maker.getByRole("heading", { name: "Target areas" }).count()).toBe(0);
  });
});

describe("reconciliation", () => {
  it("finds a payment that is on no statement, which two people settle in the ledger", async () => {
    // Two days ago, 10:00 in Nairobi: paid by our records and the ledger's,
    // but the provider's statement for the day has no such line.
    const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const paidAt = `${day}T07:00:00Z`;
    const [transfer, attempt] = [newId(), newId()];
    const recon = createPool({
      url: stack.services.databaseOf("recon-svc"),
      applicationName: "journey",
    });
    try {
      await recon.query(
        `INSERT INTO payments (transfer_id, batch_id, programme_id, country, rail, amount,
                               currency, status, version, changed_at)
         VALUES ($1, $2, $3, 'KE', 'mpesa-ke', 300000, 'KES', 'booked', 9, $4)`,
        [transfer, newId(), newId(), paidAt],
      );
      await recon.query(
        `INSERT INTO payment_attempts (attempt_id, transfer_id, number, reference, status,
                                       rail_id, confirmed_at)
         VALUES ($1, $2, 1, $3, 'confirmed', 'RJOURNEY01', $4)`,
        [attempt, transfer, crypto.randomUUID(), paidAt],
      );
    } finally {
      await recon.end();
    }
    const float = async () => {
      const { body } = await ask("auditor", "GET", "/ledger/accounts/rail_float:mpesa-ke:KES");
      const [balance] = body["balances"] as { amount_minor: string }[];
      return BigInt(balance?.amount_minor ?? "0");
    };
    const before = await float();

    const page = await enter("maker", "/pay/reconciliation");
    await page.getByRole("heading", { name: "Reconciliation" }).waitFor();
    await page.getByLabel("Provider").selectOption({ label: "M-Pesa Kenya" });
    await page.getByLabel("Day", { exact: true }).fill(day);
    await page.getByRole("button", { name: "Match", exact: true }).click();
    await page.getByText("0 of 1 agree; 1 new case.").waitFor({ timeout: 30_000 });
    const row = page.getByRole("row").filter({ hasText: "Missing on the provider's statement" });
    await row.first().waitFor();
    await checkAccess(page, "reconciliation");
    await row.getByRole("link", { name: /^Case / }).click();

    await page.getByRole("button", { name: "Take this case" }).click();
    await page.getByText("Being settled").first().waitFor();
    await page.getByLabel("Gain: the float holds more than the books say").check();
    await page.getByLabel("Amount, in KES").fill("3000");
    await page.getByLabel("Why?").fill("The provider never paid it, so its float still holds it.");
    await page.getByRole("button", { name: "Propose", exact: true }).click();
    // Nobody approves their own.
    await page.getByText("You proposed this, so somebody else approves it.").waitFor();
    await checkAccess(page, "reconciliation-case");
    expect(await float()).toBe(before);

    const other = await enter("approver", new URL(page.url()).pathname);
    await other
      .getByLabel("Why do you decide so?")
      .fill("Their statement for the day has no such line.");
    await other.getByRole("button", { name: "Approve", exact: true }).click();
    await other.getByText(/^Adjusted in the ledger: /).waitFor();
    await other.getByText("Settled", { exact: true }).first().waitFor();
    expect(await float()).toBe(before + 300_000n);
    // An auditor sees it all, and may change none of it.
    const auditor = await enter("auditor", new URL(page.url()).pathname);
    await auditor.getByText("Approved", { exact: true }).waitFor();
    expect(await auditor.getByRole("button", { name: /Take|Propose|Approve|Settle/ }).count()).toBe(
      0,
    );
  });
});

describe("a grievance", () => {
  /** As Africa's Talking calls us: the gateway, then notify-svc. */
  const callback = async (channel: "ussd" | "sms", form: Record<string, string>) => {
    const path = channel === "ussd" ? "ussd" : "sms";
    const response = await fetch(
      `${stack.site}/api/beneficiary-channel/${path}/${callbackSecret(CALLBACK_SECRET, channel)}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      },
    );
    return { status: response.status, text: await response.text() };
  };
  // A Kenyan whom the first journey paid.
  const person = DEMO[0]?.people.filter(({ status }) => status === "approved").at(-1);
  const phone = `+254${(person?.phone ?? "").replace(/^0/, "")}`;
  const session = crypto.randomUUID();
  const dial = (text: string) =>
    callback("ussd", { sessionId: session, serviceCode: "*384*1#", phoneNumber: phone, text });

  it("checks the last payment, is filed by USSD, pauses payouts and is resolved in Admin", async () => {
    // In Swahili, the language of their record.
    expect((await dial("")).text).toMatch(/^CON Uplifta\n1\. Hali yangu/);
    await expect
      .poll(async () => (await dial("2")).text, { timeout: 30_000 })
      .toMatch(/^END Malipo yako ya mwisho: KES [\d,]+ tarehe \d\d\/\d\d\/\d{4}\.$/);
    expect((await dial("3*1")).text).toMatch(/^CON Tueleze/);
    const filed = await dial("3*1*Pesa ya Desemba haikufika");
    expect(filed.text).toMatch(/^END Asante\. Namba yako ni G[A-Z2-9]{6}\. .*yamesimamishwa/);
    const number = /G[A-Z2-9]{6}/.exec(filed.text)?.[0] ?? "";
    // Its payouts are paused at once (D42): it is on hold, which payouts respect.
    expect((await dial("1")).text).toMatch(/^END Malipo yako yamesimamishwa/);

    const verifier = await enter("verifier", "/beneficiary/grievances");
    await verifier.getByRole("link", { name: number }).click();
    await verifier.getByRole("heading", { name: `Grievance ${number}` }).waitFor();
    await verifier.getByText("Paused", { exact: true }).first().waitFor();
    await checkAccess(verifier, "grievance");
    await verifier.getByRole("button", { name: "Take it" }).click();
    await verifier.getByRole("heading", { name: "Resolve" }).waitFor();
    await verifier.getByRole("button", { name: "Reveal: What they said" }).click();
    await verifier.getByLabel("Why do you need to see it?").fill("To look into the grievance");
    await verifier.getByRole("button", { name: "Reveal", exact: true }).click();
    await verifier.getByText("Pesa ya Desemba haikufika").waitFor();

    const before = await ask("verifier", "GET", `/beneficiaries/${person?.id ?? ""}`);
    expect(before.body).toMatchObject({ status: "on_hold" });
    await verifier
      .getByLabel("What was found, and what was done")
      .fill("The provider confirmed the payment arrived late");
    await verifier.getByRole("button", { name: "Resolve it" }).click();
    await verifier.getByText("Resolved", { exact: true }).first().waitFor();
    const after = await ask("verifier", "GET", `/beneficiaries/${person?.id ?? ""}`);
    expect(after.body).toMatchObject({ status: "approved" });
  });

  it("about staff, by SMS, is seen only by integrity officers", async () => {
    const sent = await callback("sms", {
      id: `ATXid_${crypto.randomUUID()}`,
      from: phone,
      to: "12345",
      text: "4 The agent asked me for 500 shillings",
      date: "2026-12-21 10:00:00",
    });
    expect(sent.status).toBe(200);
    const { body } = await ask("integrity", "GET", "/grievances?status=open");
    const [allegation] = body["grievances"] as { grievance_id: string; number: string }[];
    // Who filed it is theirs to know, and nobody else's.
    expect(allegation).toMatchObject({ kind: "staff_misconduct", beneficiary_id: person?.id });
    const id = allegation?.grievance_id ?? "";

    const integrity = await enter("integrity", "/beneficiary/grievances");
    await integrity.getByRole("link", { name: allegation?.number ?? "" }).click();
    await integrity.getByRole("button", { name: "Take it" }).click();
    await integrity.getByRole("button", { name: "Reveal: What they said" }).click();
    await integrity.getByLabel("Why do you need to see it?").fill("To look into the allegation");
    await integrity.getByRole("button", { name: "Reveal", exact: true }).click();
    await integrity.getByText("The agent asked me for 500 shillings").waitFor();
    await checkAccess(integrity, "allegation");

    // Nobody else, past the app too (D41).
    for (const user of ["verifier", "risk", "admin"] as const) {
      expect([403, 404], user).toContain((await ask(user, "GET", `/grievances/${id}`)).status);
    }
    expect((await ask("auditor", "GET", `/grievances/${id}`)).body).toMatchObject({
      complete: false,
      words_token: null,
      owner: null,
    });
    const auditor = await enter("auditor", `/beneficiary/grievances/${id}`);
    await auditor.getByText("Restricted: only integrity officers").waitFor();
    expect(await auditor.getByRole("button", { name: /Take|Reveal/ }).count()).toBe(0);
  });
});

describe("each role", () => {
  const menu = async (page: Page) =>
    (await page.getByRole("navigation", { name: "Modules" }).getByRole("link").allInnerTexts()).map(
      (name) => name.replace(/\s+Later$/, ""),
    );
  it("sees the modules that are theirs", async () => {
    const all = async (user: UserName) => menu(await enter(user));
    const pay = ["Payout batches", "Needs a person", "Kill switches"];
    const finance = [...pay, "Reconciliation"];
    const insights = ["Programmes at a glance", "Payouts by provider", "Money", "Fraud"];
    expect(await all("maker")).toEqual([
      "Overview",
      "Programmes",
      ...finance,
      "Ledger",
      ...insights,
    ]);
    expect(await all("manager")).toEqual([
      "Overview",
      "Programmes",
      "Registry",
      ...pay,
      ...insights,
    ]);
    expect(await all("officer")).toEqual(["Overview", "Programmes", "Registry", ...insights]);
    expect(await all("integrity")).toEqual(["Overview", "Grievances", ...insights]);
    expect(await all("admin")).toEqual([
      "Overview",
      "Programmes",
      "Kill switches",
      ...insights,
      "Settings",
    ]);
    expect(await all("auditor")).toEqual([
      "Overview",
      "Programmes",
      "Registry",
      "Verify",
      "Grievances",
      ...finance,
      "Audit trail",
      "Ledger",
      ...insights,
    ]);
  });

  it("is told so on a page that is not theirs, and works only in their own countries", async () => {
    const page = await enter("officer", "/pay/batches");
    await page.getByRole("heading", { name: "Not a page for your role" }).waitFor();
    await page.getByRole("link", { name: "Programmes" }).first().click();
    await page.getByRole("link", { name: KENYA }).waitFor();
    expect(await page.getByText(MALAWI).count()).toBe(0);

    const manager = await enter("manager", "/pay/stops");
    await manager.getByLabel("Stop what").selectOption("country");
    expect(await manager.getByLabel("Which one").locator("option").allInnerTexts()).toEqual([
      "Choose…",
      "Kenya",
    ]);
  });
});

describe("a session", () => {
  it("outlives a reload, though no token is ever stored, and ends everywhere", async () => {
    const page = await enter("maker", "/pay/batches?status=completed");
    await page.getByRole("link", { name: `Batch ${shortId(kenya)}` }).waitFor();
    expect(new URL(page.url()).search).toBe("?status=completed");
    const kept = await page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.cookie,
      ]),
    );
    expect(kept).toBe('[[],[["uplifta.signed-in","yes"]],""]');
    await page.reload();
    await page.getByRole("link", { name: `Batch ${shortId(kenya)}` }).waitFor();
    expect(page.url()).toBe(`${stack.site}/pay/batches?status=completed`);

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("heading", { name: "Sign in to Uplifta Admin" }).waitFor();
    await checkAccess(page, "sign-in");
    // The next person here has to say who they are.
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: "maker", exact: true }).waitFor();
  });

  it("gets new tokens without a word, and says so when it is over", async () => {
    stack.signIn.lifetime = 21; // Renewed with 20 seconds left, so after one.
    const page = await enter("approver", `/pay/batches/${kenya}`);
    const before = stack.signIn.refreshes;
    await page.waitForTimeout(1500);
    // Several requests at once need one renewal: a refresh token works once.
    await page.getByRole("link", { name: "Overview" }).click();
    await page.getByRole("heading", { name: "Payments that need a person" }).waitFor();
    await page.getByRole("link", { name: "Payout batches" }).first().click();
    await page.getByRole("link", { name: `Batch ${shortId(kenya)}` }).waitFor();
    expect(stack.signIn.refreshes).toBeGreaterThan(before);

    stack.signIn.endSessions();
    await page.getByText("Your session has ended").waitFor({ timeout: 20_000 });
    stack.signIn.lifetime = 300;
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: "approver", exact: true }).click();
    await page.getByRole("heading", { name: "Payout batches" }).waitFor();
    expected("400");
  });

  it("cannot be started with an answer nobody here asked for", async () => {
    const page = await visit();
    await page.goto(`${stack.site}/auth/callback?code=somebody-elses&state=made-up`);
    await page.getByText("The sign-in did not work").waitFor();
    expect(page.url()).toBe(`${stack.site}/`);

    // Nor while they are signing in themselves: the code is not even tried.
    let tried = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/token")) tried += 1;
    });
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: "maker", exact: true }).waitFor();
    await page.goto(`${stack.site}/auth/callback?code=somebody-elses&state=made-up`);
    await page.getByText("The sign-in did not work").waitFor();
    expect(tried).toBe(0);
  });
});

it("fits a phone 375 pixels wide", async () => {
  const page = await enter("auditor", "/", PHONE);
  for (const [path, name] of [
    ["/", "home"],
    ["/programmes", "programmes"],
    ["/pay/batches", "batches"],
    [`/pay/batches/${kenya}`, "batch"],
    ["/pay/stops", "stops"],
    ["/trace/audit", "trail"],
    ["/trace/ledger", "ledger"],
    ["/registry", "registry"],
    ["/verify", "verify"],
    ["/nowhere", "not-found"],
  ] as const) {
    await page.goto(stack.site + path);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await expect.poll(() => page.getByText("One moment…").count(), { timeout: 15_000 }).toBe(0);
    await checkAccess(page, name);
  }
});

it("runs no script that is not ours, and cannot be framed", async () => {
  const page = await visit();
  const response = await page.goto(stack.site);
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("script-src 'self';");
  expect(policy).not.toContain("unsafe");
  const ran = await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.injected = true";
    document.head.append(script);
    return "injected" in window;
  });
  expect(ran).toBe(false);
  expected("Content Security Policy");
});

// Phase 3 is done when a beneficiary enrolled offline syncs, is deduplicated,
// verified and paid (PLAN.md). Each step is by somebody else, as the rules say.
describe("a beneficiary enrolled offline", () => {
  it("syncs, is looked for among the others, verified, found eligible, approved and paid", async () => {
    const programme = DEMO[0]?.programme.id ?? "";
    const centre = latLngToCell(0.0617, 34.2422, 7);
    const [lat, lng] = cellToLatLng(centre);
    const area = await ask("manager", "POST", `/programmes/${programme}/areas`, {
      area_id: newId(),
      name: "Siaya market",
      cells: gridDisk(centre, 1),
    });
    expect([200, 201]).toContain(area.status);
    const person = {
      country: "KE",
      fullName: "Akoth Nyar Alego",
      nationalId: "23456789",
      dateOfBirth: "1984-03-09",
      phone: "0199008123",
    };
    await stack.knowPerson(person);

    // An agent of their own, proposed by one person and let in by a risk analyst (D28).
    const keys = generateKeyPairSync("ed25519");
    const agent = "agent-ke-alego-1";
    const proposed = await ask("manager", "POST", "/agents", {
      agent_id: agent,
      country: "KE",
      public_key: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    });
    expect(proposed.status).toBe(201);
    const approved = await ask("risk", "POST", `/agents/${agent}/decisions`, {
      decision: "approve",
      version: proposed.body["version"],
      reason: "Met them at their shop in Siaya",
    });
    expect(approved.body).toMatchObject({ status: "approved" });

    // Counted and enrolled on a phone with no network, then synced.
    const phone = phoneOf(stack.site, USERS.officer.id, () =>
      stack.signIn.auth.userToken(USERS.officer),
    );
    const beneficiary = newId();
    const gps = `${lat.toFixed(6)},${lng.toFixed(6)}`;
    const common = { programme_id: programme, evidence: null, photo: null, gps_accuracy: 8 };
    await phone.keep({
      ...common,
      kind: "household",
      recorded_at: new Date(Date.now() - 3_600_000).toISOString(),
      body: {
        household_id: newId(),
        beneficiary_id: beneficiary,
        full_name: person.fullName,
        language: "sw",
        gps,
        members: 5,
        consent: {
          language: "sw",
          method: "signature",
          statement: STATEMENT,
          evidence_sha256: "cd".repeat(32),
          given_at: new Date(Date.now() - 3_700_000).toISOString(),
        },
      },
    });
    await phone.keep({
      ...common,
      kind: "enrollment",
      recorded_at: new Date(Date.now() - 3_500_000).toISOString(),
      body: {
        enrollment_id: newId(),
        beneficiary_id: beneficiary,
        full_name: person.fullName,
        national_id: person.nationalId,
        date_of_birth: person.dateOfBirth,
        gps,
        language: "sw",
      },
    });
    const synced = await phone.sync();
    expect(synced).toMatchObject({ sent: 2, held: 0, refused: 0, problem: null });

    // The agent registers where they are paid, by the code on their card.
    const record = async () =>
      (await ask("verifier", "GET", `/beneficiaries/${beneficiary}`)).body as {
        status: string;
        registration_code: string | null;
        version: number;
      };
    const enrolled = await record();
    expect(enrolled).toMatchObject({ status: "enrolled" });
    const registration = {
      registration_id: newId(),
      agent_id: agent,
      registration_code: enrolled.registration_code ?? "",
      rail: "mpesa-ke" as const,
      number: person.phone,
    };
    const signature = sign(null, Buffer.from(signedText(registration)), keys.privateKey);
    const registered = await fetch(`${stack.site}/api/payout-numbers`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-uplifta-agent-signature": signature.toString("base64"),
      },
      body: JSON.stringify(registration),
    });
    expect(registered.status).toBe(201);
    await expect
      .poll(
        async () =>
          (await ask("verifier", "GET", `/beneficiaries/${beneficiary}/duplicates`)).body["looked"],
        { timeout: 30_000, interval: 500 },
      )
      .toBe(true);

    // A verifier, who did not enrol them, checks the card in Admin.
    const verifier = await enter("verifier", `/registry/people/${beneficiary}`);
    await verifier.getByText("Nobody looks like them.").waitFor();
    await verifier.getByLabel("Number on the ID card").fill(person.nationalId);
    await verifier.getByRole("button", { name: "Verify", exact: true }).click();
    await verifier.getByText("Verified: now verified.").waitFor();

    // If they were drawn for a call, somebody who neither enrolled nor verified them calls.
    const calls = await ask("risk", "GET", `/programmes/${programme}/back-checks`);
    const call = (calls.body["back_checks"] as { beneficiary_id: string }[]).find(
      (check) => check.beneficiary_id === beneficiary,
    );
    if (call !== undefined) {
      const risk = await enter("risk", `/verify?programme=${programme}`);
      const row = risk.getByRole("row").filter({ hasText: shortId(beneficiary) });
      await row.getByLabel("What was said").fill("They confirmed their household and phone");
      await row.getByRole("button", { name: "Record" }).click();
      await risk.getByText("Recorded.").waitFor();
    }

    const decided = await ask("manager", "POST", `/programmes/${programme}/eligibility`, {});
    expect(decided.body["eligible"]).toBeGreaterThanOrEqual(1);
    expect(await record()).toMatchObject({ status: "eligible" });

    // A programme manager approves them; they had no hand in it so far.
    const manager = await enter("manager", `/registry/people/${beneficiary}`);
    await manager.getByRole("button", { name: "Approve" }).click();
    await manager.getByLabel("Why are they approved?").fill("Verified, called and eligible");
    await manager.getByRole("button", { name: "Approve" }).click();
    await manager.getByText("Done. Their record is up to date.").waitFor();
    expect(await record()).toMatchObject({ status: "approved" });

    // Paid in the next cycle, by one person preparing and two others approving.
    const cycle = await ask("manager", "POST", `/programmes/${programme}/cycles`, {
      cycle_id: newId(),
      name: "February 2027",
      amount: { amount_minor: "300000", currency: "KES" },
      pay_on: "2027-02-15",
    });
    expect(cycle.status).toBe(201);
    const maker = await enter(
      "maker",
      `/pay/batches/new?programme=${programme}&cycle=${String(cycle.body["cycle_id"])}`,
    );
    await maker.getByText("KES 93,000.00").waitFor();
    await maker.getByRole("button", { name: "Prepare batch" }).click();
    await maker.getByText("Waiting for approval", { exact: true }).waitFor({ timeout: 30_000 });
    const batch = maker.url().split("/").at(-1) ?? "";
    for (const [n, user] of (["approver", "second"] as const).entries()) {
      const approver = await enter(user, `/pay/batches/${batch}`);
      await approveButton(approver).click();
      await approver.getByText(`${String(n + 1)} of 2`, { exact: true }).waitFor();
    }
    await maker.getByText("31 of 31 paid").waitFor({ timeout: 90_000 });
    const { body } = await ask("maker", "GET", `/payout-batches/${batch}/transfers?limit=50`);
    const theirs = (body["transfers"] as { beneficiary_id: string; status: string }[]).find(
      (transfer) => transfer.beneficiary_id === beneficiary,
    );
    expect(theirs?.status).toMatch(/^(confirmed|booked)$/);
  });
});

describe("insights", () => {
  interface Account {
    code: string;
    normal_side: "debit" | "credit";
    balances: { amount_minor: string; currency: string }[];
  }
  interface Flow {
    account_code: string;
    currency: string;
    debits: string;
    credits: string;
  }
  /** The ledger's balances, and Insights' sums of its lines, on the ledger's side of each account. */
  async function books() {
    const ledger = (await ask("auditor", "GET", "/ledger/accounts")).body["accounts"] as Account[];
    const flows = (await ask("auditor", "GET", "/insights/ledger-flows")).body[
      "accounts"
    ] as Flow[];
    const side = new Map(ledger.map((a) => [a.code, a.normal_side]));
    const theirs = new Map<string, bigint>();
    for (const account of ledger) {
      for (const { amount_minor, currency } of account.balances) {
        if (BigInt(amount_minor) !== 0n)
          theirs.set(`${account.code} ${currency}`, BigInt(amount_minor));
      }
    }
    const ours = new Map<string, bigint>();
    for (const flow of flows) {
      const net = BigInt(flow.debits) - BigInt(flow.credits);
      const balance = side.get(flow.account_code) === "credit" ? -net : net;
      if (balance !== 0n) ours.set(`${flow.account_code} ${flow.currency}`, balance);
    }
    return { theirs, ours };
  }

  it("match the ledger's totals, account by account and programme by programme (PLAN 4.4)", async () => {
    // Insights hears of each entry by Kafka, moments after the ledger posts it.
    const same = (a: Map<string, bigint>, b: Map<string, bigint>) =>
      a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
    let last = await books();
    for (
      let tries = 0;
      tries < 60 && !(last.theirs.size > 0 && same(last.ours, last.theirs));
      tries++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      last = await books();
    }
    expect([...last.ours].sort()).toEqual([...last.theirs].sort());

    // What a programme received, less what it delivered, is what its fund and reserve hold.
    const dashboard = (await ask("auditor", "GET", "/insights/dashboard"))
      .body as unknown as Dashboard;
    expect(dashboard.programmes.length).toBeGreaterThan(0);
    const delivered = dashboard.programmes.reduce(
      (n, p) => n + BigInt(p.delivered.amount_minor),
      0n,
    );
    expect(delivered).toBeGreaterThan(0n);
    for (const programme of dashboard.programmes) {
      const held = ["programme_fund", "payout_reserved"]
        .map((kind) => last.theirs.get(`${kind}:${programme.programme_id} USD`) ?? 0n)
        .reduce((a, b) => a + b, 0n);
      expect(
        BigInt(programme.received.amount_minor) - BigInt(programme.delivered.amount_minor),
      ).toBe(held);
    }
    expect(BigInt(dashboard.money.delivered.amount_minor)).toBe(delivered);
  });

  it("shows every staff role the figures, and only those of their countries", async () => {
    for (const [path, heading] of [
      ["/insights/programmes", "Programmes at a glance"],
      ["/insights/payouts", "Payouts by provider"],
      ["/insights/money", "Money"],
      ["/insights/risk", "Fraud"],
    ] as const) {
      const page = await enter("auditor", path);
      await page.getByRole("heading", { name: heading, exact: true }).waitFor();
      await page.getByText("Up to date with what happened by").waitFor();
      await checkAccess(page, `insights${path.replaceAll("/", "-")}`);
    }
    const officer = await enter("officer", "/insights/programmes");
    await officer.getByText("Only the countries you work in are counted.").waitFor();
    const theirs = (await ask("officer", "GET", "/insights/dashboard"))
      .body as unknown as Dashboard;
    expect(new Set(theirs.programmes.map((p) => p.country))).toEqual(new Set(["KE"]));
  });
});
