import { createHash } from "node:crypto";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import {
  AuditRecordedV1,
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationPaymentDeclinedV1,
  DonationSucceededV3,
  RiskDecisionMadeV1,
  createEvent,
  createRegistry,
  donationEvents,
  encodeEvent,
  uuidV7,
} from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { createKafkaConsumer } from "@uplifta/inbox";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { kafkaPublisher } from "@uplifta/outbox";
import type { App } from "@uplifta/service";
import { createTestDatabase, createTopics, uniqueTopic } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { buildApp } from "../src/app.ts";
import { LIMITS } from "../src/rules.ts";
import { forget, notePayment } from "../src/screening.ts";
import { migrationSets } from "../src/server.ts";

let auth: TestAuth;
let pool: Pool;
let app: App;
const lines: string[] = [];

beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "risk_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "risk-test", max: 20 });
  app = buildApp({
    version: "test",
    logger: createLogger({
      service: "risk-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    authenticate: auth.authenticatorOf("risk-svc"),
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(() => pool.query("TRUNCATE blocks, screenings, outbox"));

const hash = (text: string) => createHash("sha256").update(text).digest("base64url");

/** A card payment of 5 pounds by a guest, unless the test says otherwise. */
interface Question {
  stage: string;
  donor_id: string;
  amount: { amount_minor: string; currency: string };
  network_hash: string | null;
  email_hash: string | null;
  instrument_hash: string | null;
  full_name: string | null;
}
const question = (fields: Partial<Question> = {}) => ({
  screening_id: uuidV7(),
  stage: "payment",
  donation_id: uuidV7(),
  donor_id: uuidV7(),
  method: "card",
  amount: { amount_minor: "500", currency: "GBP" },
  network_hash: null,
  email_hash: null,
  instrument_hash: hash("a card"),
  full_name: null,
  late: false,
  payment: null,
  ...fields,
});
async function ask(body: ReturnType<typeof question>) {
  const response = await app.inject({
    method: "POST",
    url: "/screenings",
    headers: { authorization: `Bearer ${await auth.serviceToken("donation-svc", "risk-svc")}` },
    payload: body,
  });
  return {
    status: response.statusCode,
    ...response.json<{ outcome: string; rules: string[] }>(),
  };
}
const asUser = async (role: string, method: "GET" | "POST", url: string, body?: object) => {
  const token = await auth.userContext({ id: `${role}-1`, roles: [role as never] }, "risk-svc");
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { payload: body }),
  });
};

type Asked = ReturnType<typeof question>;
const envelope = (asked: Asked, version: number) => ({
  producer: "donation-svc",
  trace_id: "0".repeat(31) + "1",
  aggregate_id: asked.donation_id,
  aggregate_version: version,
});
const about = (asked: Asked) => ({
  donation_id: asked.donation_id,
  donor_id: asked.donor_id,
  gateway: "paypal" as const,
});
const declined = (asked: Asked) =>
  createEvent(DonationPaymentDeclinedV1, {
    ...envelope(asked, 3),
    payload: {
      ...about(asked),
      amount: money(500n, "GBP"),
      screening_id: asked.screening_id,
      failure_code: "processor_5100",
    },
  });
const paid = (asked: Asked) =>
  createEvent(DonationSucceededV3, {
    ...envelope(asked, 4),
    payload: {
      ...about(asked),
      amount: money(500n, "GBP"),
      fee: money(20n, "GBP"),
      gateway_reference: "CAP1",
      method: "card",
      schedule: "one_off",
      restriction: { kind: "unrestricted" },
      receipt_number: "UPL-2026-000042",
    },
  });
const disputeId = uuidV7();
const disputed = (asked: Asked) =>
  createEvent(DonationDisputedV1, {
    ...envelope(asked, 5),
    payload: {
      ...about(asked),
      gateway_reference: "PP-D-1",
      dispute_id: disputeId,
      amount: money(500n, "GBP"),
    },
  });
const disputeClosed = (asked: Asked, outcome: "won" | "lost") =>
  createEvent(DonationDisputeClosedV1, {
    ...envelope(asked, 6),
    payload: {
      ...about(asked),
      gateway_reference: "PP-D-1",
      dispute_id: disputeId,
      outcome,
      reinstated: money(outcome === "won" ? 500n : 0n, "GBP"),
    },
  });
const hear = (event: Parameters<typeof notePayment>[1]) =>
  withTransaction(pool, (client) => notePayment(client, event));

async function sent() {
  const { rows } = await pool.query<{ payload: unknown }>("SELECT payload FROM outbox");
  const known = createRegistry([AuditRecordedV1, RiskDecisionMadeV1]);
  return rows.map(({ payload }) => known.parse(payload));
}
const auditActions = async () =>
  (await sent()).flatMap((event) =>
    event.type === "audit.recorded" ? [event.payload.action] : [],
  );

describe("testing stolen cards", () => {
  it("ends after a few small declines, and the network stays blocked with any card", async () => {
    const network_hash = hash("bot");
    const outcomes: string[] = [];
    for (let n = 0; n < 30; n++) {
      const asked = question({ network_hash, instrument_hash: hash(`stolen ${String(n)}`) });
      const { outcome } = await ask(asked);
      outcomes.push(outcome);
      if (outcome === "allow") await hear(declined(asked));
    }
    expect(outcomes.filter((outcome) => outcome === "allow")).toHaveLength(LIMITS.smallDeclines);
    expect(outcomes.slice(LIMITS.smallDeclines)).not.toContain("allow");

    const later = question({ stage: "gift", network_hash, instrument_hash: null });
    expect(await ask(later)).toMatchObject({ outcome: "block", rules: ["blocked_network"] });
    const { rows } = await pool.query("SELECT id FROM blocks");
    expect(rows).toHaveLength(1);
    expect((await auditActions()).filter((action) => action === "network.blocked")).toHaveLength(1);
  });

  it("cannot outrun the news of the declines by trying all at once", async () => {
    const network_hash = hash("fast bot");
    const tries = Array.from({ length: 50 }, (_, n) =>
      ask(question({ network_hash, instrument_hash: hash(`stolen ${String(n)}`) })),
    );
    const allowed = (await Promise.all(tries)).filter(({ outcome }) => outcome === "allow");
    expect(allowed).toHaveLength(LIMITS.unpaidCards - 1);
  });

  it("is not what a few declined gifts of an ordinary size are", async () => {
    const network_hash = hash("family");
    for (let n = 0; n <= LIMITS.smallDeclines; n++) {
      const amount = { amount_minor: "5000", currency: "GBP" };
      const asked = question({ network_hash, amount });
      expect((await ask(asked)).outcome).toBe("allow");
      await hear(declined(asked));
    }
  });

  it("is also seen on one gift, and one email address, from many networks", async () => {
    for (const shared of [{ donor_id: uuidV7() }, { email_hash: hash("bot@example.org") }]) {
      let last;
      for (let n = 0; n <= LIMITS.smallDeclines; n++) {
        const asked = question({
          ...shared,
          network_hash: hash(`${JSON.stringify(shared)} ${String(n)}`),
          instrument_hash: hash(`card ${String(n)}`),
        });
        last = await ask(asked);
        await hear(declined(asked));
      }
      expect(last).toMatchObject({ outcome: "block", rules: ["card_testing"] });
    }
  });

  it("is not seen in an evening of donors who share an address and pay", async () => {
    const network_hash = hash("community hall");
    for (let n = 0; n < LIMITS.cardsFromNetwork; n++) {
      const asked = question({ network_hash, instrument_hash: hash(`guest ${String(n)}`) });
      expect((await ask(asked)).outcome).toBe("allow");
      await hear(n % 7 === 0 ? declined(asked) : paid(asked));
    }
  });

  it("is forgiven when a risk analyst lifts the block, and then counted anew", async () => {
    const network_hash = hash("office");
    const tryCard = async (n: number) => {
      const asked = question({ network_hash, instrument_hash: hash(`card ${String(n)}`) });
      const { outcome } = await ask(asked);
      if (outcome === "allow") await hear(declined(asked));
      return outcome;
    };
    for (let n = 0; n <= LIMITS.smallDeclines; n++) await tryCard(n);
    const listed = await asUser("risk_analyst", "GET", "/blocks");
    const [block] = listed.json<{ blocks: { block_id: string }[] }>().blocks;
    const lift = `/blocks/${block?.block_id ?? ""}/lift`;
    expect((await asUser("risk_analyst", "POST", lift, { reason: "x" })).statusCode).toBe(400);
    const reason = "The office called us.";
    expect((await asUser("risk_analyst", "POST", lift, { reason })).statusCode).toBe(204);
    expect((await asUser("risk_analyst", "POST", lift, { reason })).statusCode).toBe(404);

    const left = await asUser("auditor", "GET", "/blocks");
    expect(left.json()).toEqual({ blocks: [] });

    const after = [];
    for (let n = 100; n < 110; n++) after.push(await tryCard(n));
    expect(after.filter((outcome) => outcome === "allow")).toHaveLength(LIMITS.smallDeclines);
    const audited = (await sent()).find(
      (event) => event.type === "audit.recorded" && event.payload.action === "network.unblocked",
    );
    expect(audited?.payload).toMatchObject({
      actor: { type: "user", id: "risk_analyst-1" },
      reason,
    });
  });
});

describe("velocity", () => {
  it.each([
    ["instrument_velocity", { instrument_hash: hash("one card") }, LIMITS.withInstrument],
    ["email_velocity", { stage: "gift", email_hash: hash("one@example.org") }, LIMITS.withEmail],
    [
      "network_velocity",
      { stage: "gift", instrument_hash: null, network_hash: hash("one network") },
      LIMITS.giftsFromNetwork,
    ],
  ] as const)("%s counts every try, also at the same moment", async (rule, fields, limit) => {
    const asked = Array.from({ length: limit + 5 }, () => {
      const one = question(fields);
      return rule === "instrument_velocity" ? one : { ...one, instrument_hash: null };
    });
    const answers = await Promise.all(asked.map(ask));
    expect(answers.filter(({ outcome }) => outcome === "allow")).toHaveLength(limit);
    expect(answers.find(({ outcome }) => outcome === "block")?.rules).toEqual([rule]);
  });

  it("does not count the tries it blocked, so that waiting always helps", async () => {
    const fields = { stage: "gift", email_hash: hash("keen@example.org"), instrument_hash: null };
    for (let n = 0; n < LIMITS.withEmail; n++) await ask(question(fields));
    // Those were nearly an hour ago. The donor has kept trying ever since.
    await pool.query("UPDATE screenings SET created_at = created_at - interval '59 minutes'");
    for (let n = 0; n < 15; n++) expect((await ask(question(fields))).outcome).toBe("block");
    await pool.query("UPDATE screenings SET created_at = created_at - interval '2 minutes'");
    expect((await ask(question(fields))).outcome).toBe("allow");
  });

  it("is over after an hour", async () => {
    const fields = { stage: "gift", email_hash: hash("slow@example.org"), instrument_hash: null };
    for (let n = 0; n <= LIMITS.withEmail; n++) await ask(question(fields));
    expect((await ask(question(fields))).outcome).toBe("block");
    await pool.query("UPDATE screenings SET created_at = created_at - interval '61 minutes'");
    expect((await ask(question(fields))).outcome).toBe("allow");
  });
});

describe("what is known of a donor", () => {
  const large = { stage: "gift", amount: { amount_minor: "60000", currency: "GBP" } };

  it("spares a donor who has paid before the bank's extra check", async () => {
    const donor_id = uuidV7();
    expect((await ask(question({ ...large, donor_id }))).outcome).toBe("verify");
    const first = question({ donor_id });
    await ask(first);
    await hear(paid(first));
    expect((await ask(question({ ...large, donor_id }))).outcome).toBe("allow");
  });

  it("does not trust an email address for that, since anyone can type one", async () => {
    const email_hash = hash("ana@example.org");
    const first = question({ email_hash });
    await ask(first);
    await hear(paid(first));
    expect((await ask(question({ ...large, email_hash }))).outcome).toBe("verify");
  });

  it("refuses a card whose owner disputes a gift, until the dispute is won", async () => {
    const instrument_hash = hash("disputed card");
    const gift = question({ instrument_hash });
    await ask(gift);
    await hear(paid(gift));
    await hear(disputed(gift));
    expect((await ask(question({ instrument_hash }))).rules).toEqual(["disputed_card"]);
    await hear(disputeClosed(gift, "won"));
    expect((await ask(question({ instrument_hash }))).outcome).toBe("allow");
  });
});

describe("a name", () => {
  it("on the list stops the gift, and an analyst sees which entry", async () => {
    const asked = question({ stage: "gift", full_name: "DRAGOMIREK Viktor" });
    expect(await ask(asked)).toMatchObject({ outcome: "block", rules: ["sanctions_list"] });
    const response = await asUser("risk_analyst", "GET", "/decisions?outcome=block");
    expect(response.json()).toMatchObject({
      decisions: [{ donation_id: asked.donation_id, list_entry: "MOCK-001" }],
    });
  });

  it("is kept nowhere: not in the database, the events or the log", async () => {
    await ask(question({ stage: "gift", full_name: "Viktor Dragomirek" }));
    await ask(question({ stage: "gift", full_name: "Quenby Unlisted" }));
    const { rows } = await pool.query<{ all: string }>(
      `SELECT (SELECT json_agg(s) FROM screenings s)::text || (SELECT json_agg(o) FROM outbox o)::text
       AS all`,
    );
    expect(rows[0]?.all).toContain("sanctions_list");
    expect((rows[0]?.all ?? "") + lines.join("")).not.toMatch(/Dragomirek|Quenby/i);
  });
});

describe("every decision", () => {
  it("is audited and published, a yes as much as a no", async () => {
    const yes = question();
    const no = question({ full_name: "Zephyrina Quillfeather" });
    await ask(yes);
    await ask(no);
    const events = await sent();
    for (const [asked, outcome] of [
      [yes, "allow"],
      [no, "block"],
    ] as const) {
      const ofGift = events.filter(({ payload }) =>
        JSON.stringify(payload).includes(asked.donation_id),
      );
      expect(ofGift.map(({ type }) => type).sort()).toEqual([
        "audit.recorded",
        "risk.decision_made",
      ]);
      expect(await auditActions()).toContain(`donation.risk_${outcome}`);
    }
  });

  it("is made once, however often and how quickly it is asked for", async () => {
    const asked = question();
    const answers = await Promise.all(Array.from({ length: 6 }, () => ask(asked)));
    expect(new Set(answers.map(({ outcome }) => outcome))).toEqual(new Set(["allow"]));
    expect(await sent()).toHaveLength(2);
    // Also when the rules would say something else by now.
    expect((await ask({ ...asked, full_name: "Viktor Dragomirek" })).outcome).toBe("allow");
  });

  it("can be asked for by donation-svc alone, and read by analysts and auditors", async () => {
    const may = (method: "GET" | "POST", url: string) =>
      whoMayCall(auth, "risk-svc", async (headers) => {
        const payload = method === "POST" ? { payload: {} } : {};
        return (await app.inject({ method, url, headers, ...payload })).statusCode;
      });
    expect(await may("POST", "/screenings")).toEqual({
      users: [],
      services: ["donation-svc"],
      anonymous: false,
    });
    const readers = { services: [], anonymous: false };
    for (const url of ["/decisions", "/blocks"]) {
      const allowed = await may("GET", url);
      expect({ ...allowed, users: allowed.users.sort() }).toEqual({
        ...readers,
        users: ["auditor", "risk_analyst"],
      });
    }
    expect(await may("POST", `/blocks/${uuidV7()}/lift`)).toEqual({
      ...readers,
      users: ["risk_analyst"],
    });
  });

  it("refuses an address where a hash belongs", async () => {
    for (const fields of [{ email_hash: "ana@example.org" }, { network_hash: "203.0.113.7" }]) {
      expect((await ask(question(fields))).status).toBe(400);
    }
  });
});

it("takes the news of a payment twice, late, or about a gift it never saw", async () => {
  const asked = question();
  await ask(asked);
  await hear(declined(question()));
  await hear(paid(question()));
  await hear(paid(asked));
  await hear(declined(asked));
  await hear(paid(asked));
  const { rows } = await pool.query("SELECT payment FROM screenings");
  expect(rows).toEqual([{ payment: "paid" }]);
});

it("forgets after half a year whose gift it was, and keeps the decision", async () => {
  await ask(question({ network_hash: hash("n"), email_hash: hash("e") }));
  await ask(question());
  await pool.query(
    `UPDATE screenings SET created_at = now() - interval '181 days' WHERE network IS NOT NULL`,
  );
  await forget(pool);
  const { rows } = await pool.query(
    "SELECT network, email, instrument IS NULL AS gone, outcome FROM screenings ORDER BY created_at",
  );
  expect(rows).toEqual([
    { network: null, email: null, gone: true, outcome: "allow" },
    { network: null, email: null, gone: false, outcome: "allow" },
  ]);
});

it("hears of payments from Kafka, each once", async () => {
  const brokers = inject("kafkaBrokers");
  const topic = uniqueTopic("donation");
  const consumerName = uniqueTopic("risk");
  await createTopics(brokers, [topic, `dlq.${consumerName}`]);
  const asked = question();
  await ask(asked);
  const consumer = createKafkaConsumer({
    consumer: consumerName,
    brokers,
    topics: [topic],
    pool,
    registry: donationEvents,
    handler: notePayment,
  });
  await consumer.start();
  const publisher = kafkaPublisher({ brokers, clientId: "test" });
  try {
    const event = declined(asked);
    const message = {
      eventId: event.event_id,
      eventType: event.type,
      topic,
      key: asked.donation_id,
      value: JSON.stringify(encodeEvent(DonationPaymentDeclinedV1, event)),
      headers: {},
    };
    await publisher.publish([message, message]);
    await vi.waitFor(
      async () => {
        const { rows } = await pool.query("SELECT payment FROM screenings");
        expect(rows).toEqual([{ payment: "declined" }]);
      },
      { timeout: 30_000, interval: 200 },
    );
  } finally {
    await publisher.close();
    await consumer.stop();
  }
});
