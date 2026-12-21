// What an officer does with the app, in a real browser whose profile outlives
// it, as a phone's does: set up once with a network, then work without one.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type axeCore from "axe-core";
import { chromium, devices, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { AREA, OUT_DIR, PROGRAMME, startStack, type Stack, type UserName } from "./stack.ts";

type Axe = typeof axeCore;
const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
/** Set SCREENSHOTS to a folder to look at every page. */
const pictures = process.env["SCREENSHOTS"];
const PIN = "402817";
const WRONG = "402818";
const HOME = { latitude: 0.178312, longitude: 34.301277, accuracy: 8 };

let stack: Stack;
let profile = "";
let context: BrowserContext | undefined;
/** What the browser complained about: blocked by our policy, or an error in our code. */
const complaints: string[] = [];

beforeAll(async () => {
  stack = await startStack({
    pgUrl: inject("pgUrl"),
    redisUrl: inject("redisUrl"),
    brokers: inject("kafkaBrokers"),
  });
});
afterAll(() => stack.close());
afterEach(async () => {
  await context?.close();
  context = undefined;
  if (profile !== "") rmSync(profile, { recursive: true, force: true });
  profile = "";
  await stack.bringBack();
  await stack.retirePhones();
  expect(complaints.splice(0)).toEqual([]);
});

/** Opens the app on this test's phone: a small, slow one. */
async function openApp(language = "en-GB", path = "/"): Promise<Page> {
  if (profile === "") profile = mkdtempSync(join(tmpdir(), "field-app-"));
  context = await chromium.launchPersistentContext(profile, {
    ...devices["Galaxy S5"],
    locale: language,
    reducedMotion: "reduce",
    geolocation: HOME,
    permissions: ["geolocation"],
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.on("pageerror", (error) => complaints.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") {
      complaints.push(`${message.text()} ${message.location().url}`);
    }
  });
  await page.goto(stack.site + path);
  return page;
}
/** The app and the whole browser are closed. What is left is on the disk. */
async function closeApp(): Promise<void> {
  await context?.close();
  context = undefined;
}
/** No network, and nobody there if there were one. */
async function goOffline(): Promise<void> {
  await context?.setOffline(true);
  await stack.takeAway();
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
async function enterPin(page: Page, pin = PIN): Promise<void> {
  await page.getByLabel("PIN", { exact: true }).fill(pin);
  await button(page, "Unlock").click();
}
async function signIn(page: Page, user: UserName = "officer"): Promise<void> {
  await button(page, "Sign in").click();
  await page.getByRole("link", { name: user, exact: true }).click();
}
async function setUp(): Promise<Page> {
  const page = await openApp();
  await signIn(page);
  await page.getByLabel("PIN", { exact: true }).fill(PIN);
  await page.getByLabel("The same PIN again").fill(PIN);
  await button(page, "Start").click();
  await page.getByRole("heading", { name: PROGRAMME }).waitFor();
  await page.getByRole("link", { name: "Sync status" }).click();
  await page.getByText("Ready", { exact: true }).waitFor();
  return page;
}
const home = (page: Page) => page.getByRole("link", { name: "Home" }).click();

async function sign(page: Page): Promise<void> {
  const canvas = page.getByRole("img", { name: "They sign here" });
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("nowhere to sign");
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 60, { steps: 5 });
  await page.mouse.up();
  await button(page, "They agree").click();
}
async function findPlace(page: Page): Promise<void> {
  await button(page, "Find this place").click();
  await page.getByText("Found, within 8 metres").waitFor();
}
/** A photo as a phone makes it: 12 megapixels, full of detail. */
async function photo(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 4000;
    canvas.height = 3000;
    const pen = canvas.getContext("2d");
    for (let n = 0; n < 4000; n++) {
      if (pen !== null) pen.fillStyle = `hsl(${String((n * 37) % 360)} 60% 50%)`;
      pen?.fillRect((n * 977) % 4000, (n * 613) % 3000, 90, 70);
    }
    return canvas.toDataURL("image/jpeg", 0.95).split(",")[1] ?? "";
  });
  return Buffer.from(bytes, "base64");
}
async function count(page: Page, name: string, members: number): Promise<void> {
  await page.getByRole("link", { name: "Count a household" }).click();
  await sign(page);
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("How many people live here?").fill(String(members));
  await findPlace(page);
  await button(page, "Save on this phone").click();
  await page.getByText(name, { exact: true }).first().waitFor();
}
async function enroll(page: Page, name: string, id: string): Promise<void> {
  await page.getByRole("link", { name: `Enroll: ${name}` }).click();
  await page.getByText("Consent was given when they were counted.").waitFor();
  expect(await page.getByLabel("Full name").inputValue()).toBe(name);
  await page.getByLabel("National ID number").fill(id);
  await page.getByLabel("Date of birth").fill("1961-04-17");
  await findPlace(page);
  await button(page, "Save on this phone").click();
  await page.getByRole("heading", { name: "My work" }).waitFor();
}

async function checkAccess(page: Page, name: string): Promise<void> {
  await page.evaluate(axe);
  const found = await page.evaluate(async () => {
    const { run } = (window as unknown as { axe: Axe }).axe;
    const tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];
    const { violations } = await run(document, { runOnly: tags });
    return violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ html }) => html).join(" ")}`);
  });
  expect(found, name).toEqual([]);
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(wide, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
  if (pictures !== undefined) {
    mkdirSync(pictures, { recursive: true });
    await page.screenshot({ path: `${pictures}/${name}.png`, fullPage: true });
  }
}

/** Every row of every store, with its bytes as text. */
const stored = (page: Page): Promise<{ keys: string[]; text: string }> =>
  page.evaluate(async () => {
    const wait = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(new Error("cannot read"));
        };
      });
    const db = await wait(indexedDB.open("uplifta-field"));
    const keys: string[] = [];
    let text = "";
    for (const name of db.objectStoreNames) {
      const store = db.transaction(name).objectStore(name);
      for (const row of (await wait(store.getAll())) as Record<string, unknown>[]) {
        keys.push(String(row["key"] ?? row["id"]));
        for (const value of Object.values(row)) {
          if (value instanceof ArrayBuffer) text += new TextDecoder("latin1").decode(value);
          else if (value instanceof Uint8Array) text += new TextDecoder("latin1").decode(value);
          else text += String(value);
        }
      }
    }
    db.close();
    return { keys: keys.sort(), text };
  });
const kinds = (keys: string[]) => keys.map((key) => key.split(":")[0]);
/** What is there with no family's data: the PIN's row, the phone's sync state and its key. */
const KEPT_ANYWAY = ["assignments", "device", "device", "device-key"];

/** Whether the words are anywhere on the disk, in either way Chrome writes text. */
function onDisk(words: readonly string[]): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(profile, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = readFileSync(join(entry.parentPath, entry.name));
    for (const word of words) {
      if (bytes.includes(word) || bytes.includes(Buffer.from(word, "utf16le"))) {
        found.push(`${word} in ${entry.name}`);
      }
    }
  }
  return found;
}

describe("without a network (PLAN 3.6)", () => {
  it("an officer counts and enrolls households, and a restart loses nothing", async () => {
    let page = await setUp();
    await goOffline();
    await page.getByText("No network").first().waitFor();
    await home(page);
    await page.getByText(AREA).waitFor();
    const people = [
      ["Achieng Odhiambo", "28415539", 5],
      ["Wafula Barasa", "28415540", 3],
      ["Nekesa Simiyu", "28415541", 7],
    ] as const;
    for (const [name, , members] of people) await count(page, name, members);
    for (const [name, id] of people.slice(0, 2)) await enroll(page, name, id);
    expect(await page.getByText("5 waiting").count()).toBe(1);

    // Somebody whom nobody counted, with their voice and a photo, and half done.
    await page.getByRole("link", { name: "Enroll somebody not counted" }).click();
    await page.getByRole("radio", { name: "Voice" }).check();
    await button(page, "Record").click();
    await page.getByText("Recording…").waitFor();
    await page.waitForTimeout(500);
    await button(page, "Stop").click();
    await button(page, "They agree").click();
    await page.getByLabel("Full name").fill("Moraa Nyaboke");
    const taken = await photo(page);
    expect(taken.length).toBeGreaterThan(1_000_000);
    await page
      .getByLabel("Take a photo")
      .setInputFiles({ name: "IMG_1.jpg", mimeType: "image/jpeg", buffer: taken });
    const picture = page.getByRole("img", { name: "The photo you took" });
    await picture.waitFor();
    const size = await page.getByText(/^\d+ KB$/).textContent();
    expect(Number(size?.split(" ")[0])).toBeLessThan(500);
    expect(
      await picture.evaluate((image: HTMLImageElement) => [
        image.naturalWidth,
        image.naturalHeight,
      ]),
    ).toEqual([1280, 960]);
    await page.getByLabel("National ID number").fill("28415542");

    // The phone is switched off, and on again: still nobody to ask.
    await closeApp();
    page = await openApp("en-GB", new URL(page.url()).pathname);
    await context?.setOffline(true);
    await page.getByText("5 waiting").waitFor();
    await enterPin(page);
    await page.getByRole("img", { name: "The photo you took" }).waitFor();
    await page.getByLabel("Voice").waitFor();
    expect(await page.getByLabel("Full name").inputValue()).toBe("Moraa Nyaboke");
    expect(await page.getByLabel("National ID number").inputValue()).toBe("28415542");
    await page.getByLabel("Date of birth").fill("1974-11-02");
    await findPlace(page);
    await button(page, "Save on this phone").click();
    await page.getByText("Moraa Nyaboke").first().waitFor();
    for (const [name] of people) {
      expect(await page.getByText(name, { exact: true }).count()).toBe(1);
    }
    expect(await page.getByRole("link", { name: /^Enroll: / }).count()).toBe(1);
    expect(await page.getByText("6 waiting").count()).toBe(1);

    // On the phone it is all encrypted: in the store, and wherever Chrome puts things.
    const { keys, text } = await stored(page);
    expect(kinds(keys).filter((kind) => kind === "record")).toHaveLength(6);
    expect(kinds(keys).filter((kind) => kind === "draft")).toEqual([]);
    const secrets = [
      ...people.flatMap(([name, id]) => [name, id]),
      "Moraa Nyaboke",
      "28415542",
      "34.301277",
      PIN,
    ];
    for (const secret of [...secrets, "full_name"]) expect(text).not.toContain(secret);
    await closeApp();
    expect(onDisk(secrets)).toEqual([]);
    expect(onDisk(["uplifta-field"])).not.toEqual([]);
  });

  it("is small and quick on a cheap phone, from the first visit", async () => {
    const page = readFileSync(join(OUT_DIR, "index.html"), "utf8");
    const scripts = [...page.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map(
      ([, file = ""]) => gzipSync(readFileSync(join(OUT_DIR, file))).length,
    );
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(300_000);

    await setUp();
    const phone = await context?.newPage();
    if (phone === undefined) throw new Error("no phone");
    // As Chrome's developer tools imitate a low-end phone.
    const tools = await phone.context().newCDPSession(phone);
    await tools.send("Emulation.setCPUThrottlingRate", { rate: 6 });
    await phone.goto(stack.site);
    await phone.getByLabel("PIN", { exact: true }).waitFor();
    const opened = await phone.evaluate(() => performance.now());
    await enterPin(phone);
    await phone.getByRole("heading", { name: PROGRAMME }).waitFor();
    const ready = await phone.evaluate(() => performance.now());
    if (pictures !== undefined)
      writeFileSync(`${pictures}/times.txt`, JSON.stringify({ opened, ready, scripts }));
    expect(opened).toBeLessThan(5_000);
    expect(ready).toBeLessThan(15_000);

    const { installabilityErrors } = await tools.send("Page.getInstallabilityErrors");
    expect(installabilityErrors).toEqual([]);
    const manifest = await tools.send("Page.getAppManifest");
    expect(manifest.errors).toEqual([]);
    expect(manifest.data).toContain("Uplifta Field");
  });
});

describe("consent", () => {
  it("comes before any question, and a no leaves nothing behind", async () => {
    const page = await setUp();
    await home(page);
    await page.getByRole("link", { name: "Count a household" }).click();
    await page.getByRole("heading", { name: "Consent" }).waitFor();
    expect(await page.getByLabel("Full name").count()).toBe(0);
    expect(await button(page, "They agree").isDisabled()).toBe(true);
    // Read in their language, whatever the officer's is.
    await page.getByText("Je, unakubali?").waitFor();
    await page.getByRole("radio", { name: "English" }).check();
    await page.getByText("Do you agree?", { exact: false }).last().waitFor();
    await button(page, "They do not agree").click();
    await page.getByText("Nothing recorded yet.").waitFor();
    expect(kinds((await stored(page)).keys)).toEqual(KEPT_ANYWAY);

    // Nor does a form that somebody starts over.
    await page.getByRole("link", { name: "Count a household" }).click();
    await sign(page);
    await page.getByLabel("Full name").fill("Wanjiru");
    await button(page, "Start over").click();
    await page.getByText("Nothing recorded yet.").waitFor();
    expect(kinds((await stored(page)).keys)).toEqual(KEPT_ANYWAY);
  });
});

describe("the form", () => {
  it("says at the door what would be refused later", async () => {
    const page = await setUp();
    await home(page);
    await page.getByRole("link", { name: "Enroll somebody not counted" }).click();
    await sign(page);
    await button(page, "Save on this phone").click();
    for (const problem of [
      "Enter their name.",
      "This is not how an ID number looks in this country.",
      "Enter a date in the past.",
      "Stand at their home and find the place.",
    ]) {
      await page.getByText(problem).waitFor();
    }
    await page
      .getByLabel("Take a photo")
      .setInputFiles({ name: "x.jpg", mimeType: "image/jpeg", buffer: Buffer.from("no photo") });
    await page.getByText("This photo cannot be read. Take another.").waitFor();
    expect(await page.getByText("0 waiting").count()).toBe(1);
    await checkAccess(page, "form-errors");
  });
});

describe("the PIN", () => {
  it("opens the phone, and wipes it after ten wrong ones, restarts included", async () => {
    let page = await setUp();
    await home(page);
    await count(page, "Achieng Odhiambo", 5);
    await button(page, "Lock").click();
    expect(await page.getByText("Achieng").count()).toBe(0);
    await page.getByLabel("PIN", { exact: true }).fill("12345");
    expect(await button(page, "Unlock").isDisabled()).toBe(true);
    for (let left = 9; left > 5; left--) {
      await enterPin(page, WRONG);
      await page.getByText(`${String(left)} more tries`).waitFor();
    }
    await closeApp();
    page = await openApp();
    await enterPin(page, WRONG);
    await page.getByText("5 more tries").waitFor();
    // The right one sets it back.
    await enterPin(page);
    await page.getByText("Achieng Odhiambo").waitFor();
    await button(page, "Lock").click();
    for (let left = 9; left > 0; left--) {
      await enterPin(page, WRONG);
      await page.getByText(`${String(left)} more tr`).waitFor();
    }
    await enterPin(page, WRONG);
    await page.getByText("This phone was wiped after too many wrong PINs.").waitFor();
    expect((await stored(page)).keys).toEqual([]);
    await button(page, "Sign in").waitFor();
  });

  it("is asked for again when the phone was left alone", async () => {
    const page = await setUp();
    await page.clock.install();
    await button(page, "Lock").click();
    await enterPin(page);
    await button(page, "Lock").waitFor();
    await page.clock.runFor(4 * 60_000);
    expect(await button(page, "Lock").count()).toBe(1);
    await page.clock.runFor(61_000);
    await page.getByRole("heading", { name: "Locked" }).waitFor();
  });

  it("can be forgotten, and then everything goes, but not by one touch", async () => {
    const page = await setUp();
    await home(page);
    await count(page, "Achieng Odhiambo", 5);
    await button(page, "Lock").click();
    await button(page, "I forgot my PIN").click();
    await page.getByText("This erases 1 record that was never sent, for good.").waitFor();
    await button(page, "Cancel").click();
    await button(page, "I forgot my PIN").click();
    await button(page, "Yes, erase it all").click();
    await button(page, "Sign in").waitFor();
    expect((await stored(page)).keys).toEqual([]);
  });
});

describe("sync", () => {
  it("sends what was taken down, and a correction of it, and says so", async () => {
    const page = await setUp();
    await home(page);
    await count(page, "Auma Okoth", 4);
    await page.getByText("1 waiting").first().waitFor();
    await page.getByText("Waiting", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Sync status" }).click();
    await button(page, "Sync now").click();
    await page.getByText("0 waiting").first().waitFor();
    await home(page);
    await page.getByText("Sent", { exact: true }).waitFor();
    await checkAccess(page, "sent");

    await page.getByRole("link", { name: "Correct: Auma Okoth, household" }).click();
    await page.getByRole("heading", { name: "Correct a record" }).waitFor();
    expect(await page.getByLabel("Full name").inputValue()).toBe("Auma Okoth");
    await page.getByLabel("How many people live here?").fill("6");
    await button(page, "Save on this phone").click();
    await page.getByText("6 people").waitFor();
    await page.getByText("1 waiting").first().waitFor();
    await page.getByRole("link", { name: "Sync status" }).click();
    await button(page, "Sync now").click();
    await page.getByText("0 waiting").first().waitFor();
    await checkAccess(page, "synced");
  });
});

describe("the assignments", () => {
  it("are only the officer's, and no other officer's sign-in changes them", async () => {
    let page = await setUp();
    await home(page);
    expect(await page.getByText("Malawi").count()).toBe(0);
    await closeApp();
    page = await openApp("en-GB", "/sync");
    await enterPin(page);
    stack.signIn.endSessions();
    await button(page, "Sync now").click();
    await page.getByRole("link", { name: "other", exact: true }).click();
    await enterPin(page);
    await page.getByText("This phone belongs to another officer.").first().waitFor();
    await home(page);
    await page.getByRole("heading", { name: PROGRAMME }).waitFor();
  });

  it("are for field officers", async () => {
    const page = await openApp();
    await signIn(page, "manager");
    await page.getByLabel("PIN", { exact: true }).fill(PIN);
    await page.getByLabel("The same PIN again").fill(PIN);
    await button(page, "Start").click();
    await page.getByRole("link", { name: "Sync status" }).click();
    await page.getByText("Only field officers can use this app.").first().waitFor();
  });
});

it("is usable by everybody, in English and Swahili", async () => {
  const page = await openApp("sw-KE");
  await button(page, "Ingia").waitFor();
  expect(await page.evaluate(() => document.documentElement.lang)).toBe("sw");
  await checkAccess(page, "welcome-sw");
  await button(page, "English").click();
  await checkAccess(page, "welcome");
  await signIn(page);
  // Back from signing in, once the page is there, not while it loads.
  await page.getByRole("heading", { name: "Choose a PIN" }).waitFor();
  await checkAccess(page, "choose-pin");
  await page.getByLabel("PIN", { exact: true }).fill(PIN);
  await page.getByLabel("The same PIN again").fill(WRONG);
  await button(page, "Start").click();
  await page.getByText("The two PINs are not the same.").waitFor();
  await page.getByLabel("The same PIN again").fill(PIN);
  await button(page, "Start").click();
  await page.getByRole("heading", { name: PROGRAMME }).waitFor();
  await count(page, "Achieng Odhiambo", 5);
  await checkAccess(page, "home");
  await page.getByRole("link", { name: "Count a household" }).click();
  await page.getByRole("heading", { name: "Consent" }).waitFor();
  await checkAccess(page, "consent");
  await page.getByRole("radio", { name: "Voice" }).check();
  await checkAccess(page, "consent-voice");
  await home(page);
  await page.getByRole("link", { name: "Enroll: Achieng Odhiambo" }).click();
  await page.getByLabel("National ID number").waitFor();
  await checkAccess(page, "enroll");
  await button(page, "Kiswahili").click();
  await page.getByText("Nambari ya kitambulisho cha taifa").waitFor();
  await checkAccess(page, "enroll-sw");
  await page.getByRole("link", { name: "Hali ya usawazishaji" }).click();
  await checkAccess(page, "sync-sw");
  await button(page, "Funga").click();
  await checkAccess(page, "locked-sw");
});
