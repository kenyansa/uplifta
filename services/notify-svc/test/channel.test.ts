// The beneficiary's own channel: the USSD menu and text messages to us, as
// Africa's Talking sends them (§9.2 KYB-7, PLAN 4.3).
import { createTestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { callbackSecret } from "../src/channel.ts";
import { NotOurCountry, type Caller } from "../src/people.ts";
import { migrationSets } from "../src/server.ts";
import { SCREEN_MAX, TEXTS, smsGrievance, ussd, type Facts } from "../src/ussd.ts";

const SECRET = "a secret that is long enough for the tests";
const PHONE = "+254712000001";
const lines: string[] = [];
const callers = new Map<string, Caller>();
const filed: {
  channel: string;
  sourceId: string;
  phone: string;
  kind: string;
  words: string | null;
}[] = [];
const texts: { phone: string; text: string }[] = [];
const registry = { down: false, holding: true, foreign: false };
let pool: Pool;
let app: App;

beforeAll(async () => {
  const auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "notify_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "notify-test", max: 5 });
  app = buildApp({
    version: "test",
    logger: createLogger({
      service: "notify-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    siteUrl: "http://localhost:5171",
    send: () => Promise.reject(new Error("no emails here")),
    authenticate: auth.authenticatorOf("notify-svc"),
    channel: {
      grievances: {
        caller(phone) {
          if (registry.down) return Promise.reject(new Error("down"));
          if (registry.foreign) return Promise.resolve({ country: undefined, beneficiary: null });
          return Promise.resolve(callers.get(phone) ?? { country: "KE", beneficiary: null });
        },
        file(grievance) {
          if (registry.down) return Promise.reject(new Error("down"));
          if (registry.foreign) return Promise.reject(new NotOurCountry("no"));
          const same = filed.findIndex(
            (one) => one.channel === grievance.channel && one.sourceId === grievance.sourceId,
          );
          if (same === -1) filed.push(grievance);
          const n = same === -1 ? filed.length : same + 1;
          return Promise.resolve({
            number: `GABCD${String(n).padStart(2, "2")}`,
            holding: registry.holding,
          });
        },
      },
      send(phone, text) {
        texts.push({ phone, text });
        return Promise.resolve("ATXid_1");
      },
      secret: SECRET,
      helpNumber: "0800 000 000",
    },
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await pool.query("DELETE FROM sms");
  callers.clear();
  filed.length = 0;
  texts.length = 0;
  lines.length = 0;
  Object.assign(registry, { down: false, holding: true, foreign: false });
});

/** What Africa's Talking posts for one step of a session. */
async function dial(
  text: string,
  { sessionId = "ATUid_1", phone = PHONE, secret = callbackSecret(SECRET, "ussd") } = {},
) {
  const response = await app.inject({
    method: "POST",
    url: `/ussd/${secret}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      sessionId,
      serviceCode: "*384*12345#",
      phoneNumber: phone,
      networkCode: "63902",
      text,
    }).toString(),
  });
  return {
    status: response.statusCode,
    type: response.headers["content-type"],
    text: response.body,
  };
}
function known(status = "approved", language = "sw") {
  const id = uuidV7();
  callers.set(PHONE, { country: "KE", beneficiary: { id, status, language } });
  return id;
}

describe("the menu", () => {
  const facts = (more: Partial<Facts> = {}): Facts => ({
    language: "en",
    status: "approved",
    lastPayment: null,
    help: "0800 000 000",
    ...more,
  });

  it("fits one screen everywhere, in both languages", () => {
    const paid = { amount: money(1_234_567n, "TZS"), at: new Date("2026-12-21T10:00:00Z") };
    const screens: string[] = [];
    for (const language of ["en", "sw"] as const) {
      for (const status of ["approved", "enrolled", "on_hold", "graduated", "rejected", null]) {
        for (const text of ["", "1", "2", "3", "3*1", "9"]) {
          const step = ussd(text, facts({ language, status, lastPayment: paid }));
          if ("say" in step) screens.push(step.say);
        }
      }
      const t = TEXTS[language];
      screens.push(`END ${t.filed("GABCDEF", true, true)}`, `END ${t.later}`, `END ${t.notOurs}`);
    }
    for (const screen of screens) {
      expect(screen.length, screen).toBeLessThanOrEqual(SCREEN_MAX);
      expect(screen, screen).toMatch(/^(CON|END) [\x20-\x7E\n]+$/);
    }
  });

  it("files what was chosen with their own words, which may hold a *", () => {
    expect(ussd("3*1*It did not come *again*", facts())).toEqual({
      file: { kind: "not_received", words: "It did not come *again*" },
    });
    expect(ussd("3*4*0", facts())).toEqual({ file: { kind: "staff_misconduct", words: null } });
    expect(ussd("3*6", facts())).toMatchObject({ end: true });
    expect(ussd("1*1", facts())).toMatchObject({ end: true });
  });

  it("tells a text message's kind by the menu's number at its start", () => {
    expect(smsGrievance("1 The money did not come")).toEqual({
      kind: "not_received",
      words: "The money did not come",
    });
    expect(smsGrievance("4. The agent asked for money")).toMatchObject({
      kind: "staff_misconduct",
    });
    expect(smsGrievance("100 shillings were missing")).toEqual({
      kind: "other",
      words: "100 shillings were missing",
    });
  });
});

describe("by USSD", () => {
  it("shows their status and last payment, in their language", async () => {
    const id = known();
    await pool.query(
      `INSERT INTO sms (id, transfer_id, beneficiary_id, amount, currency, created_at)
       VALUES ($1, $2, $3, 300000, 'KES', '2026-12-15T09:00:00Z'),
              ($4, $5, $3, 250000, 'KES', '2026-11-15T09:00:00Z')`,
      [uuidV7(), uuidV7(), id, uuidV7(), uuidV7()],
    );
    expect(await dial("")).toEqual({
      status: 200,
      type: "text/plain; charset=utf-8",
      text: `CON ${TEXTS.sw.menu}`,
    });
    expect((await dial("1")).text).toBe(`END ${TEXTS.sw.status.paid("")}`);
    expect((await dial("2")).text).toBe("END Malipo yako ya mwisho: KES 3,000 tarehe 15/12/2026.");
  });

  it("tells a number that is nobody's nothing about anybody, and lets it file", async () => {
    expect((await dial("1")).text).toBe(`END ${TEXTS.en.unknown}`);
    expect((await dial("2")).text).toBe(`END ${TEXTS.en.unknown}`);
    registry.holding = false;
    expect((await dial("3*5*I was left out of the list")).text).toMatch(
      /^END Thank you\. Your number is G/,
    );
    expect(filed).toMatchObject([{ kind: "other", phone: PHONE }]);
  });

  it("files a grievance once per session, and says that payments are paused", async () => {
    known("approved", "en");
    expect((await dial("3")).text).toBe(`CON ${TEXTS.en.kinds}`);
    expect((await dial("3*1")).text).toBe(`CON ${TEXTS.en.words}`);
    const first = await dial("3*1*The December money did not come");
    expect(first.text).toBe(`END ${TEXTS.en.filed("GABCD21", true, false)}`);
    expect((await dial("3*1*The December money did not come")).text).toBe(first.text);
    expect(filed).toEqual([
      {
        channel: "ussd",
        sourceId: "ATUid_1",
        phone: PHONE,
        kind: "not_received",
        words: "The December money did not come",
      },
    ]);
  });

  it("says about staff that only the integrity team sees it", async () => {
    registry.holding = false;
    expect((await dial("3*4*The officer asked for money")).text).toContain(
      "Only our integrity team sees this.",
    );
  });

  it("apologises when the registry does not answer, or the country is not ours", async () => {
    registry.down = true;
    expect((await dial("")).text).toBe(`END ${TEXTS.en.later}`);
    registry.down = false;
    registry.foreign = true;
    expect((await dial("", { phone: "+447700900123" })).text).toBe(`END ${TEXTS.en.notOurs}`);
  });

  it("answers only at its secret address, and logs no number or words", async () => {
    expect((await dial("", { secret: "cbs_wrong" })).status).toBe(404);
    expect((await dial("", { secret: callbackSecret(SECRET, "sms") })).status).toBe(404);
    await dial("3*2*Paid to my brother Kamau");
    const logged = lines.join("\n");
    for (const secret of ["712000001", "Kamau", callbackSecret(SECRET, "ussd")]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("by SMS", () => {
  const incoming = async (text: string, { id = "ATXid_in1", from = PHONE } = {}) =>
    app.inject({
      method: "POST",
      url: `/sms/incoming/${callbackSecret(SECRET, "sms")}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        id,
        from,
        to: "12345",
        text,
        date: "2026-12-21 10:00:00",
        linkId: "x",
      }).toString(),
    });

  it("files a grievance once per message, and answers with its number", async () => {
    known("approved", "sw");
    expect((await incoming("2 Zimelipwa kwa jirani")).statusCode).toBe(200);
    await incoming("2 Zimelipwa kwa jirani");
    expect(filed).toEqual([
      {
        channel: "sms",
        sourceId: "ATXid_in1",
        phone: PHONE,
        kind: "wrong_person",
        words: "Zimelipwa kwa jirani",
      },
    ]);
    expect(texts[0]).toEqual({
      phone: PHONE,
      text: `Uplifta: ${TEXTS.sw.filed("GABCD21", true, false)}`,
    });
    for (const { text } of texts) expect(text.length).toBeLessThanOrEqual(160);
  });

  it("asks Africa's Talking to send it again while the registry is down", async () => {
    registry.down = true;
    expect((await incoming("help")).statusCode).toBe(503);
    expect(texts).toEqual([]);
  });
});
