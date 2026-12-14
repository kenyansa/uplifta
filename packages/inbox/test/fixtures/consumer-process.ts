// A consumer in its own process, so a test can SIGKILL it at an exact point:
//   KILL_AT=after-process  the handler's transaction has committed,
//                          the Kafka offset has not
import { createPool } from "@uplifta/db";
import { createKafkaConsumer } from "../../src/index.ts";
import { applyEffect, auditEvents } from "../helpers.ts";

const { PG_URL, BROKERS, TOPIC, CONSUMER, KILL_AT } = process.env;
if (!PG_URL || !BROKERS || !TOPIC || !CONSUMER)
  throw new Error("PG_URL, BROKERS, TOPIC, CONSUMER are required");

const pool = createPool({ url: PG_URL, applicationName: "consumer-process" });
const consumer = createKafkaConsumer({
  consumer: CONSUMER,
  brokers: BROKERS.split(","),
  topics: [TOPIC],
  pool,
  registry: auditEvents,
  sessionTimeoutMs: 6000,
  handler: (client, event) => applyEffect(client, event),
  faults: {
    afterProcess: () => {
      if (KILL_AT === "after-process") process.kill(process.pid, "SIGKILL");
    },
  },
});
await consumer.start();
