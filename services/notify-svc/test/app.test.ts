import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { DonationRefundedV1, DonationSucceededV3, createEvent, uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createKafkaConsumer } from "@uplifta/inbox";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { kafkaPublisher } from "@uplifta/outbox";
import type { App } from "@uplifta/service";
import {
  createTestDatabase,
  createTopics,
  startMailpit,
  uniqueTopic,
  type Running,
} from "@uplifta/test-utils";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { buildApp } from "../src/app.ts";
import { noteEmail, sendNext, type Mailer } from "../src/emails.ts";
import { MAX_ATTEMPTS } from "../src/sending.ts";
import { notifyEvents, noteMessage } from "../src/events.ts";
import { migrationSets } from "../src/server.ts";
import { smtp } from "../src/smtp.ts";
import { receiptEmail, type Gift } from "../src/templates.ts";

interface Message {
  Subject: string;
  MessageID: string;
  To: { Address: string }[];
  Text: string;
  HTML: string;
}

let auth: TestAuth;
let pool: Pool;
let app: App;
let mailpit: Running & { smtpUrl: string; apiUrl: string };
let mail: ReturnType<typeof smtp>;
let mailer: Mailer;
const lines: string[] = [];
const gifts = new Map<string, { gift: Gift; email: string | null }>();

const gift: Gift = {
  amount: money(2000n, "GBP"),
  receiptNumber: "UPL-2026-000042",
  succeededAt: new Date("2026-12-16T09:00:00Z"),
  monthly: false,
  country: "MW",
  paidWith: "Visa ending in 0004",
};

beforeAll(async () => {
  auth = await createTestAuth();
  mailpit = await startMailpit();
  const url = await createTestDatabase(inject("pgUrl"), "notify_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "notify-test", max: 10 });
  mail = smtp({ url: mailpit.smtpUrl, from: "Uplifta <hello@uplifta.test>" });
  const logger = createLogger({
    service: "notify-svc",
    destination: { write: (line: string) => lines.push(line) },
  });
  const siteUrl = "http://localhost:5171";
  mailer = {
    pool,
    logger,
    siteUrl,
    send: mail.send,
    findReceipt: (id) => {
      const found = gifts.get(id);
      return found === undefined ? Promise.reject(new Error("down")) : Promise.resolve(found);
    },
  };
  app = buildApp({
    version: "test",
    logger,
    pool,
    siteUrl,
    send: mail.send,
    authenticate: auth.authenticatorOf("notify-svc"),
    // channel.test.ts covers it.
    channel: {
      grievances: {
        caller: () => Promise.reject(new Error("not here")),
        file: () => Promise.reject(new Error("not here")),
      },
      send: () => Promise.reject(new Error("not here")),
      secret: "a secret that is long enough for the tests",
      helpNumber: "0800 000 000",
    },
  });
});
afterAll(async () => {
  await app.close();
  mail.close();
  await pool.end();
  await mailpit.stop();
});
afterEach(() => pool.query("DELETE FROM emails"));

async function inboxOf(address: string): Promise<Message[]> {
  const query = encodeURIComponent(`to:"${address}"`);
  const found = await fetch(`${mailpit.apiUrl}/api/v1/search?query=${query}`);
  const { messages } = (await found.json()) as { messages: { ID: string }[] };
  return Promise.all(
    messages.map(async ({ ID }) => {
      const response = await fetch(`${mailpit.apiUrl}/api/v1/message/${ID}`);
      return (await response.json()) as Message;
    }),
  );
}
const paid = (id: string) =>
  createEvent(DonationSucceededV3, {
    producer: "donation-svc",
    trace_id: "0".repeat(31) + "1",
    aggregate_id: id,
    aggregate_version: 3,
    payload: {
      donation_id: id,
      donor_id: uuidV7(),
      amount: gift.amount,
      gateway: "paypal",
      gateway_reference: "CAP1",
      method: "card",
      schedule: "one_off",
      restriction: { kind: "country", country: "MW" },
      receipt_number: gift.receiptNumber,
      fee: money(88n, "GBP"),
    },
  });
const refunded = (id: string) =>
  createEvent(DonationRefundedV1, {
    producer: "donation-svc",
    trace_id: "0".repeat(31) + "1",
    aggregate_id: id,
    aggregate_version: 5,
    payload: {
      donation_id: id,
      donor_id: uuidV7(),
      gateway: "paypal",
      gateway_reference: "CAP1",
      refund_id: uuidV7(),
      amount: money(1500n, "GBP"),
      fee_returned: money(0n, "GBP"),
    },
  });
async function note(event: Parameters<typeof noteEmail>[1]) {
  const client = await pool.connect();
  try {
    await noteEmail(client, event);
  } finally {
    client.release();
  }
}
async function newGift(email: string | null) {
  const id = uuidV7();
  gifts.set(id, { gift, email });
  await note(paid(id));
  return id;
}
const sendAll = async () => {
  while (await sendNext(mailer));
};
const states = async () =>
  (await pool.query<{ status: string }>("SELECT status FROM emails ORDER BY created_at")).rows.map(
    ({ status }) => status,
  );

describe("a receipt", () => {
  it("says what was given, in an email both people and screen readers can read", async () => {
    await newGift("ana@example.org");
    await sendAll();
    const [message] = await inboxOf("ana@example.org");
    expect(message?.Subject).toContain("UPL-2026-000042");
    for (const body of [message?.Text ?? "", message?.HTML ?? ""]) {
      for (const fact of [
        "GBP",
        "20.00",
        "UPL-2026-000042",
        "16 December 2026",
        "Malawi",
        "0004",
      ]) {
        expect(body).toContain(fact);
      }
    }
    expect(message?.HTML).toContain('<html lang="en">');
    expect(await states()).toEqual(["sent"]);
  });

  it("is sent once, however often the event comes and however many send", async () => {
    const id = await newGift("once@example.org");
    await note(paid(id));
    for (let i = 0; i < 11; i++) await newGift("once@example.org");
    await Promise.all(Array.from({ length: 8 }, sendAll));
    expect(await inboxOf("once@example.org")).toHaveLength(12);
  });

  it("is not sent if the donor gave no address", async () => {
    await newGift(null);
    await sendAll();
    expect(await states()).toEqual(["no_address"]);
  });

  it("waits while something is down, and comes in the end", async () => {
    const id = await newGift("patient@example.org");
    gifts.delete(id);
    expect(await sendNext(mailer)).toBe(true);
    expect(await sendNext(mailer)).toBe(false);
    expect(await states()).toEqual(["due"]);
    gifts.set(id, { gift, email: "patient@example.org" });
    await pool.query("UPDATE emails SET due_at = now()");
    await sendAll();
    expect(await inboxOf("patient@example.org")).toHaveLength(1);
  });

  it("is given up on in the end, with an error for someone to see", async () => {
    const id = await newGift("never@example.org");
    gifts.delete(id);
    await pool.query("UPDATE emails SET attempts = $1", [MAX_ATTEMPTS - 1]);
    await sendAll();
    expect(await states()).toEqual(["failed"]);
    expect(lines.some((line) => line.includes('"level":"error"') && line.includes(id))).toBe(true);
  });

  it("goes out again after a crash under the same Message-ID", async () => {
    await newGift("crash@example.org");
    await sendAll();
    await pool.query("UPDATE emails SET status = 'due', due_at = now()");
    await sendAll();
    const ids = (await inboxOf("crash@example.org")).map(({ MessageID }) => MessageID);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });
});

it("tells of a refund with what went back, not what was given", async () => {
  const id = uuidV7();
  gifts.set(id, { gift, email: "back@example.org" });
  await note(refunded(id));
  await sendAll();
  const [message] = await inboxOf("back@example.org");
  expect(message?.Subject).toContain("15.00");
  expect(message?.Text).toContain("Visa ending in 0004");
});

it("cannot be made to write HTML", () => {
  const { html } = receiptEmail({ ...gift, paidWith: '<img src="x">' }, "http://localhost:5171");
  expect(html).not.toContain("<img");
});

it("consumes events from Kafka", async () => {
  const brokers = inject("kafkaBrokers");
  const topic = uniqueTopic("donation");
  const consumerName = uniqueTopic("notify");
  await createTopics(brokers, [topic, `dlq.${consumerName}`]);
  const consumer = createKafkaConsumer({
    consumer: consumerName,
    brokers,
    topics: [topic],
    pool,
    registry: notifyEvents,
    handler: noteMessage,
  });
  await consumer.start();
  const publisher = kafkaPublisher({ brokers, clientId: "test" });
  try {
    const id = uuidV7();
    gifts.set(id, { gift, email: "kafka@example.org" });
    const event = paid(id);
    await publisher.publish([
      {
        eventId: event.event_id,
        eventType: event.type,
        topic,
        key: id,
        value: JSON.stringify(DonationSucceededV3.schema.encode(event)),
        headers: {},
      },
    ]);
    await vi.waitFor(
      async () => {
        expect(await states()).toHaveLength(1);
      },
      { timeout: 30_000, interval: 200 },
    );
  } finally {
    await publisher.close();
    await consumer.stop();
  }
});

describe("a sign-in link", () => {
  const ask = async (body: object) =>
    (
      await app.inject({
        method: "POST",
        url: "/emails/sign-in",
        headers: { authorization: `Bearer ${await auth.serviceToken("signin-svc", "notify-svc")}` },
        payload: body,
      })
    ).statusCode;
  const link = "http://localhost:5171/sign-in#link=s3cret-part&next=%2Fgiving";

  it("reaches the donor whole, and stays out of the logs and the database", async () => {
    expect(await ask({ email: "link@example.org", link })).toBe(204);
    const [message] = await inboxOf("link@example.org");
    expect(message?.Text).toContain(link);
    expect(message?.HTML).toContain("s3cret-part&#38;next");
    expect(lines.join("")).not.toMatch(/s3cret-part|link@example/);
    expect(await states()).toEqual([]);
  });

  it("leads to our own website or nowhere", async () => {
    for (const bad of ["http://evil.test/", "http://localhost:5171.evil.test/", "javascript:1"]) {
      expect(await ask({ email: "x@example.org", link: bad })).toBe(400);
    }
  });

  it("goes to one address only", async () => {
    for (const email of ["a@example.org, b@example.org", "a@example.org\r\nBcc: b@example.org"]) {
      expect(await ask({ email, link })).toBe(400);
    }
  });

  it("can be sent by signin-svc alone", async () => {
    const allowed = await whoMayCall(auth, "notify-svc", async (headers) => {
      const options = { method: "POST", url: "/emails/sign-in", headers, payload: {} } as const;
      return (await app.inject(options)).statusCode;
    });
    expect(allowed).toEqual({ users: [], services: ["signin-svc"], anonymous: false });
  });
});
