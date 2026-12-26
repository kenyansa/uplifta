// Each service against a real Kafka with the rules of ADR-0016: it can write
// and read what the table in packages/contracts gives it, and nothing else.
import {
  ALL_TOPICS,
  AuditRecordedV1,
  KAFKA_CONSUMERS,
  KAFKA_SERVICES,
  kafkaRightsOf,
} from "@uplifta/contracts";
import { enqueue, createRelay, kafkaPublisher } from "@uplifta/outbox";
import { createTopics, startRedpanda } from "@uplifta/test-utils";
import type { Pool } from "@uplifta/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  KAFKA_ADMIN,
  kafkaRules,
  secureKafka,
  type Rule,
} from "../../../scripts/lib/broker-access.ts";
import { createKafkaConsumer } from "../src/index.ts";
import { auditEvents, consumerDatabase, makeEvent } from "./helpers.ts";

const passwords = { admin: "the-admin", of: (user: string) => `${user}-password` };
const sasl = (username: string, password = passwords.of(username)) => ({
  sasl: { mechanism: "SCRAM-SHA-256" as const, username, password },
});
const as = (user: string, password = passwords.of(user)) => [
  ...["-X", `user=${user}`, "-X", `pass=${password}`, "-X", "sasl.mechanism=SCRAM-SHA-256"],
];
const asAdmin = as(KAFKA_ADMIN, passwords.admin);

let kafka: Awaited<ReturnType<typeof startRedpanda>>;
let pool: Pool;
beforeAll(async () => {
  kafka = await startRedpanda();
  await createTopics(kafka.brokers, [...ALL_TOPICS], 1);
  // One message in each, so that reading has something to find.
  const anybody = kafkaPublisher({ brokers: kafka.brokers, clientId: "before" });
  await anybody.publish(ALL_TOPICS.map((topic) => message(topic)));
  await anybody.close();
  await secureKafka(kafka.rpk, passwords);
  ({ pool } = await consumerDatabase(inject("pgUrl")));
}, 180_000);
afterAll(async () => {
  await pool.end();
  await kafka.stop();
});

const message = (topic: string) => ({
  eventId: "e",
  eventType: "t",
  topic,
  key: "k",
  value: "{}",
  headers: {},
});
const works = (attempt: Promise<unknown>) =>
  attempt.then(
    () => true,
    () => false,
  );

describe.concurrent.each(KAFKA_SERVICES)("%s", (service) => {
  const rights = kafkaRightsOf(service);

  it("writes its own topics, and no other", async () => {
    const publisher = kafkaPublisher({
      brokers: kafka.brokers,
      clientId: service,
      ...sasl(service),
    });
    const written = await Promise.all(
      ALL_TOPICS.map(async (topic) => ({
        topic,
        ok: await works(publisher.publish([message(topic)])),
      })),
    );
    await publisher.close();
    const done = written.filter(({ ok }) => ok).map(({ topic }) => topic);
    expect(done.sort()).toEqual([...rights.writes].sort());
  });

  it("reads what it is to hear of, and nothing else", async () => {
    // Everything that it can see, from the beginning. It never ends by itself.
    const everything = ["topic", "consume", "--regex", ".*", "--offset", "start"];
    const said = await kafka.rpkFor(8, [...everything, "--format", "GOT %t\\n", ...as(service)]);
    const named = (pattern: RegExp) =>
      [...new Set([...said.matchAll(pattern)].map(([, topic = ""]) => topic))].sort();
    expect(named(/^GOT (\S+)$/gm)).toEqual([...rights.reads].sort());
    // It sees what it writes, and is told no. The rest it does not even see.
    const refused = named(/topic (\S+) partition \d+: TOPIC_AUTHORIZATION_FAILED/g);
    expect(refused).toEqual(rights.writes.filter((topic) => !rights.reads.includes(topic)).sort());
  });
});

describe("a consumer", () => {
  it("takes part in its own group, and in nobody else's", async () => {
    const event = makeEvent("access-test");
    await enqueue(pool, AuditRecordedV1, event);
    const publisher = kafkaPublisher({
      brokers: kafka.brokers,
      clientId: "vault-svc",
      ...sasl("vault-svc"),
    });
    const relay = createRelay({ pool, publisher });
    relay.start();

    const heard: string[] = [];
    const options = {
      brokers: kafka.brokers,
      topics: [AuditRecordedV1.topic],
      pool,
      registry: auditEvents,
      handler: (_: unknown, { aggregate_id }: { aggregate_id: string }) => {
        heard.push(aggregate_id);
        return Promise.resolve();
      },
      ...sasl("audit-svc"),
    };
    const own = createKafkaConsumer({ ...options, consumer: "audit-svc" });
    await own.start();
    // The message from before, which is no event, is set aside, and does not hold it up.
    await expect.poll(() => heard, { timeout: 30_000 }).toContain("access-test");
    await own.stop();

    const others = createKafkaConsumer({ ...options, consumer: "ledger-svc" });
    await expect(others.start()).rejects.toThrow();
    await others.stop().catch(() => undefined);
    await relay.stop();
    await publisher.close();
  });
});

describe("the broker", () => {
  it("lets nobody in without a password", async () => {
    // It ends the connection without a word, so a client would only try again.
    const said = await kafka.rpkFor(8, ["topic", "list"]);
    expect(said).not.toContain("audit.events");
    expect(said).toMatch(/SASL|EOF|closed|unable to/i);
    expect(await kafka.rpkFor(8, ["topic", "list", ...as("vault-svc")])).toContain("audit.events");
  });

  it("tells a service with a wrong password so at once", async () => {
    const wrong = kafkaPublisher({
      brokers: kafka.brokers,
      clientId: "x",
      ...sasl("vault-svc", "guess"),
    });
    const refused = await wrong.publish([message("audit.events")]).then(
      () => "written",
      (error: unknown) => error,
    );
    await wrong.close();
    expect(refused).toBeInstanceOf(Error);
  }, 30_000);

  it("lets only the administrator make users, and still tells Prometheus how it is", async () => {
    await expect(kafka.rpk(["security", "user", "list"])).rejects.toThrow();
    await expect(kafka.rpk(["security", "user", "list", ...as("ledger-svc")])).rejects.toThrow();
    expect(await kafka.rpk(["security", "user", "list", ...asAdmin])).toContain("ledger-svc");
    expect((await fetch(`http://${kafka.metrics}/public_metrics`)).status).toBe(200);
  });

  it("gets back to the table when it is set up again, whatever was changed", async () => {
    const extra = ["--allow-principal", "User:risk-svc", "--operation", "write"];
    await kafka.rpk([
      ...["security", "acl", "create", ...extra, "--topic", "donation.events"],
      ...asAdmin,
    ]);
    const [lost] = kafkaRules();
    if (lost === undefined) throw new Error("no rules");
    await kafka.rpk([
      ...["security", "acl", "delete", "--allow-principal", lost.principal, "--no-confirm"],
      ...["--operation", lost.operation.toLowerCase(), "--topic", lost.resource_name],
      ...asAdmin,
    ]);
    const changed = { ...passwords, of: (user: string) => `${user}-new` };
    await secureKafka(kafka.rpk, changed);

    const listed = JSON.parse(
      await kafka.rpk(["security", "acl", "list", "--format", "json", ...asAdmin]),
    ) as { matches: Rule[] };
    const key = (rule: Rule) =>
      `${rule.principal} ${rule.operation} ${rule.resource_type} ${rule.resource_name}`;
    expect(listed.matches.map(key).sort()).toEqual(kafkaRules().map(key).sort());
    expect(await works(kafka.rpk(["topic", "list", ...as("risk-svc")]))).toBe(false);
    expect(await works(kafka.rpk(["topic", "list", ...as("risk-svc", "risk-svc-new")]))).toBe(true);
  });
});

it("every consumer has a place for what it cannot take", () => {
  for (const service of KAFKA_CONSUMERS) {
    expect(ALL_TOPICS).toContain(`dlq.${service}`);
  }
});
