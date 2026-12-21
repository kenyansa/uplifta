// Telling beneficiaries that their money has arrived (spec §8 EGR-6, §5.5).
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  createEvent,
  uuidV7,
} from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money, type Money } from "@uplifta/money";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { SANDBOX_PHONE, africasTalking } from "../src/africas-talking.ts";
import { noteMessage } from "../src/events.ts";
import { httpPeople } from "../src/people.ts";
import { MAX_ATTEMPTS } from "../src/sending.ts";
import { migrationSets, smsFrom } from "../src/server.ts";
import { paidSms } from "../src/sms-templates.ts";
import { SmsRefused, sendNextSms, type Texter } from "../src/sms.ts";

const PHONE = "+254199000001";
const TOKEN = `tok_phone_${"a".repeat(32)}`;
const KES = money(300_000n, "KES");
const lines: string[] = [];
const logger = createLogger({
  service: "notify-svc",
  destination: { write: (line: string) => lines.push(line) },
});

let pool: Pool;
let texter: Texter;
let sent: { phone: string; text: string }[] = [];
let opened: string[] = [];
let person: { language: string; phoneToken: string | null } | undefined;
let refusal: Error | undefined;

beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "notify_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "notify-sms-test", max: 10 });
  texter = {
    pool,
    logger,
    ussdCode: "*384*12345#",
    send: (phone, text) => {
      if (refusal !== undefined) return Promise.reject(refusal);
      sent.push({ phone, text });
      return Promise.resolve(`ATXid_${String(sent.length)}`);
    },
    people: {
      contact: () =>
        person === undefined ? Promise.reject(new Error("down")) : Promise.resolve(person),
      openPhone: (_token, reason) => {
        opened.push(reason);
        return Promise.resolve(PHONE);
      },
    },
  };
});
afterAll(() => pool.end());
beforeEach(async () => {
  await pool.query("DELETE FROM sms");
  [sent, opened] = [[], []];
  lines.length = 0;
  person = { language: "sw", phoneToken: TOKEN };
  refusal = undefined;
});

type Status = "accepted_by_rail" | "confirmed" | "failed" | "booked";
/** As payout-svc sends it now, with its attempts (§8.5). */
function moved(status: Status, id = uuidV7(), amount: Money = KES) {
  const { producer, trace_id, aggregate_id, aggregate_version, payload } = movedV2(
    status,
    id,
    amount,
  );
  const attempt = { attempt_id: uuidV7(), number: 1, reference: crypto.randomUUID() };
  return createEvent(PayoutTransferChangedV3, {
    producer,
    trace_id,
    aggregate_id,
    aggregate_version,
    payload: { ...payload, attempts: [{ ...attempt, status: "confirmed", rail_id: "SBX1" }] },
  });
}
function movedV2(status: Status, id = uuidV7(), amount: Money = KES) {
  return createEvent(PayoutTransferChangedV2, {
    producer: "payout-svc",
    trace_id: "0".repeat(31) + "1",
    aggregate_id: id,
    aggregate_version: 6,
    payload: {
      transfer_id: id,
      batch_id: uuidV7(),
      programme_id: uuidV7(),
      cycle_id: uuidV7(),
      beneficiary_id: uuidV7(),
      country: "KE",
      rail: "mpesa-ke",
      amount,
      status,
      reason: null,
    },
  });
}
async function note(event: Parameters<typeof noteMessage>[1]) {
  const client = await pool.connect();
  try {
    await noteMessage(client, event);
  } finally {
    client.release();
  }
}
const sendAll = async () => {
  while (await sendNextSms(texter));
};
const all = async () =>
  (
    await pool.query<{ status: string; provider_id: string | null }>(
      "SELECT status, provider_id FROM sms ORDER BY created_at",
    )
  ).rows;

describe("the words", () => {
  const facts = { amount: KES, transferId: uuidV7(), ussdCode: "*384*12345#" };
  const amounts = [
    KES,
    money(1_000_000_000n, "UGX"),
    money(99_999_900n, "TZS"),
    money(99_999_900n, "MWK"),
    money(150_050n, "BWP"),
  ];

  it.each(["sw", "en"])("fit one message that every phone can show: %s", (language) => {
    for (const amount of amounts) {
      const text = paidSms(language, { ...facts, amount });
      expect(text.length, text).toBeLessThanOrEqual(160);
      expect(text).toMatch(/^[A-Za-z0-9 .,:?*#]+$/);
      expect(text).toContain(
        "Dial *384*12345#".replace("Dial", language === "sw" ? "Piga" : "Dial"),
      );
      expect(text).toContain(facts.transferId.slice(-6).toUpperCase());
    }
  });

  it("are in their language, with the whole amount", () => {
    expect(paidSms("sw", facts)).toContain("umepokea KES 3,000. ");
    expect(paidSms("en", facts)).toContain("you have received KES 3,000. ");
    // No Chichewa yet.
    expect(paidSms("ny", facts)).toBe(paidSms("en", facts));
    expect(paidSms("en", { ...facts, amount: money(150_050n, "BWP") })).toContain("BWP 1,500.50.");
  });
});

describe("a message", () => {
  it("goes out once when the money has arrived, and leaves no phone number behind", async () => {
    const event = moved("confirmed");
    const { transfer_id } = event.payload;
    await note(moved("accepted_by_rail", transfer_id));
    expect(await all()).toEqual([]);
    for (const next of [event, event, moved("booked", transfer_id)]) await note(next);
    await Promise.all([sendAll(), sendAll(), sendAll()]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ phone: PHONE });
    expect(sent[0]?.text).toContain("KES 3,000");
    expect(opened).toEqual([`SMS about payout ${transfer_id}`]);
    expect(await all()).toEqual([{ status: "sent", provider_id: "ATXid_1" }]);

    const { rows } = await pool.query("SELECT * FROM sms");
    const kept = JSON.stringify(rows, (_, value: unknown) =>
      typeof value === "bigint" ? String(value) : value,
    );
    for (const text of [lines.join(""), kept]) {
      expect(text).toContain(transfer_id);
      expect(text).not.toMatch(/199000001|tok_phone/);
    }
  });

  it("is noted as well from news sent before payments had their attempts", async () => {
    await note(movedV2("confirmed"));
    expect(await all()).toHaveLength(1);
  });

  it("is not sent for a payment that failed, nor for old news", async () => {
    await note(moved("failed"));
    const { payload, ...event } = movedV2("confirmed");
    await note(
      createEvent(PayoutTransferChangedV1, {
        producer: "payout-svc",
        trace_id: event.trace_id,
        aggregate_id: event.aggregate_id,
        aggregate_version: 6,
        payload: { ...payload, status: "confirmed" },
      }),
    );
    expect(await all()).toEqual([]);
  });

  it("waits while something is down, and is given up on in the end", async () => {
    person = undefined;
    await note(moved("confirmed"));
    expect(await sendNextSms(texter)).toBe(true);
    expect(await sendNextSms(texter)).toBe(false);
    expect(await all()).toMatchObject([{ status: "due" }]);
    await pool.query("UPDATE sms SET due_at = now(), attempts = $1", [MAX_ATTEMPTS - 1]);
    await sendAll();
    expect(await all()).toMatchObject([{ status: "failed" }]);
    expect(lines.some((line) => line.includes('"level":"error"'))).toBe(true);
  });

  it("that is refused for good is not tried again, but somebody sees it", async () => {
    refusal = new SmsRefused("status 403");
    await note(moved("confirmed"));
    await sendAll();
    await pool.query("UPDATE sms SET due_at = now()");
    expect(await sendNextSms(texter)).toBe(false);
    expect(await all()).toEqual([{ status: "refused", provider_id: null }]);
    expect(lines.some((line) => line.includes("cannot be told of their money"))).toBe(true);
  });

  it("needs a phone: with only a bank account there is none", async () => {
    person = { language: "en", phoneToken: null };
    await note(moved("confirmed"));
    await sendAll();
    expect([await all(), opened]).toEqual([[{ status: "no_phone", provider_id: null }], []]);
  });
});

describe("calls to others", () => {
  let server: Server;
  let baseUrl = "";
  let asked: { path: string; headers: Record<string, unknown>; body: string }[] = [];
  let answer: { status: number; body: string };
  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        asked.push({ path: request.url ?? "", headers: request.headers, body });
        response.writeHead(answer.status).end(answer.body);
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    asked = [];
  });

  // What the sandbox said on 2026-12-17, word for word. `npm run test:sms` asks the real one.
  const one = (status: string, statusCode: number, messageId = "None") => ({
    status: 201,
    body: JSON.stringify({
      SMSMessageData: {
        Message: "Sent to 1/1 Total Cost: KES 0.8000 Message parts: 1",
        Recipients: [{ cost: "KES 0.8000", messageId, number: PHONE, status, statusCode }],
      },
    }),
  });
  const options = { username: "sandbox", apiKey: "key" };
  const send = () => africasTalking({ ...options, baseUrl })(PHONE, "Habari & karibu", "id");

  it("the sandbox gets every message for its own phone, never the real number", async () => {
    answer = one("Success", 101, "ATXid_b3a16a66218e5b9d2acf0068a1ea56da");
    expect(await send()).toBe("ATXid_b3a16a66218e5b9d2acf0068a1ea56da");
    expect(asked[0]).toMatchObject({ path: "/version1/messaging", headers: { apikey: "key" } });
    expect(Object.fromEntries(new URLSearchParams(asked[0]?.body))).toEqual({
      username: "sandbox",
      to: SANDBOX_PHONE,
      message: "Habari & karibu",
    });
  });

  it("a refusal hides in HTTP 201: for good if it is about the number", async () => {
    answer = one("InvalidPhoneNumber", 403);
    await expect(send()).rejects.toBeInstanceOf(SmsRefused);
    const later = [
      one("InsufficientBalance", 405),
      {
        status: 201,
        body: '{"SMSMessageData":{"Message":"InvalidSenderId","Recipients":[]}}',
      },
      { status: 401, body: "The supplied authentication is invalid" },
      { status: 500, body: "" },
      { status: 200, body: "<html>" },
    ];
    for (const said of later) {
      answer = said;
      const error: unknown = await send().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SmsRefused);
      expect(String(error)).not.toContain("199000001");
    }
  });

  it("only the sandbox is ever used, and only if it is asked for", () => {
    expect(() => africasTalking({ ...options, username: "uplifta" })).toThrow("sandbox");
    expect(() => africasTalking({ ...options, apiKey: "" })).toThrow("AFRICASTALKING_API_KEY");
    expect(() => africasTalking({ ...options, phone: "0712" })).toThrow("SMS_SANDBOX_PHONE");
    expect(() => africasTalking({ ...options, baseUrl: "https://api.africastalking.com" })).toThrow(
      "sandbox only",
    );
    const mail = () => Promise.resolve();
    expect(() => smsFrom({ SMS_PROVIDER: "twilio" }, mail)).toThrow("SMS_PROVIDER");
    expect(() => smsFrom({ NODE_ENV: "production" }, mail)).toThrow("SMS_PROVIDER");
    expect(() => smsFrom({ SMS_PROVIDER: "africastalking" }, mail)).toThrow("sandbox");
  });

  it("on a developer's machine it is an email", async () => {
    const mails: unknown[] = [];
    const mail = (to: string, { text }: { text: string }, id: string) => {
      mails.push([to, text, id]);
      return Promise.resolve();
    };
    expect(await smsFrom({}, mail)(PHONE, "Habari", "id")).toBe("id");
    expect(mails).toEqual([[`${PHONE}@sms.test`, "Habari", "id"]]);
  });

  it("the registry says how to write to somebody, the vault opens the number", async () => {
    const peer = { baseUrl, token: () => Promise.resolve("t") };
    const people = httpPeople({ registry: peer, vault: peer });
    answer = { status: 200, body: JSON.stringify({ language: "sw", phone_token: TOKEN }) };
    expect(await people.contact("b1")).toEqual({ language: "sw", phoneToken: TOKEN });
    answer = { status: 200, body: JSON.stringify({ kind: "phone", value: PHONE }) };
    expect(await people.openPhone(TOKEN, "SMS about payout 1")).toBe(PHONE);
    expect(asked.map(({ path }) => path)).toEqual([
      "/beneficiaries/b1/contact",
      `/tokens/${TOKEN}/detokenise`,
    ]);
    expect(JSON.parse(asked[1]?.body ?? "")).toEqual({ reason: "SMS about payout 1" });
    // An answer that is not what we asked for may hold anything: it is not quoted.
    answer = { status: 200, body: JSON.stringify({ kind: "account", value: PHONE }) };
    await expect(people.openPhone(TOKEN, "SMS")).rejects.toThrow(
      /^vault-svc answered HTTP 200, not what we asked for$/,
    );
  });
});
