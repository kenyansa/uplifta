// A relay in its own process, so a test can SIGKILL it at an exact point:
//   KILL_AT=after-claim    rows locked in the DB, nothing sent to Kafka yet
//   KILL_AT=after-publish  Kafka has acknowledged, rows not yet marked sent
// Without KILL_AT it publishes until the outbox is empty and exits 0.
import { createPool } from "@uplifta/db";
import { createRelay, kafkaPublisher } from "../../src/index.ts";

const { PG_URL, BROKERS, KILL_AT } = process.env;
if (PG_URL === undefined || BROKERS === undefined)
  throw new Error("PG_URL and BROKERS are required");

const die = (point: string) => () => {
  if (KILL_AT === point) process.kill(process.pid, "SIGKILL");
};

const pool = createPool({ url: PG_URL, applicationName: "relay-process" });
const publisher = kafkaPublisher({ brokers: BROKERS.split(","), clientId: "relay-process" });
const relay = createRelay({
  pool,
  publisher,
  faults: { afterClaim: die("after-claim"), afterPublish: die("after-publish") },
});
let total = 0;
for (let sent = await relay.runOnce(); sent > 0; sent = await relay.runOnce()) total += sent;
process.stdout.write(`${String(total)}\n`);
await publisher.close();
await pool.end();
