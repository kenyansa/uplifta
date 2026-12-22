// Everything goes wrong at once (§13): every rail misbehaves in every way the
// simulator knows, and services and brokers die in the middle of a batch.
// Afterwards nobody may be paid twice, and nobody may be forgotten.
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { Settings } from "../../rail-simulator/src/settings.ts";
import {
  ALL_WELL,
  BOOKS_RIGHT,
  auditTrail,
  checkBooks,
  checkPayments,
  numbersInLogs,
  overrun,
  settled,
  strangers,
} from "./checks.ts";
import { railsOf, startPlatform, until, type Platform, type Programme } from "./platform.ts";

const PEOPLE = 200;
/** Two failures in a row, each asked about in real time, and the waits between. */
const TO_THE_END = 45 * 60_000;

/** Every way to misbehave, all at once. */
const CHAOS: Settings = {
  latency_ms: 300,
  settle_ms: 1500,
  lost_requests: 3,
  lost_answers: 5,
  insufficient_float: 5,
  unknown_accounts: 2,
  wrong_names: 10,
  lost_callbacks: 10,
  duplicate_callbacks: 30,
  early_callbacks: 20,
};

let platform: Platform;
let began: Date;

beforeAll(async () => {
  platform = await startPlatform({ pgUrl: inject("pgUrl"), redisUrl: inject("redisUrl") });
  began = new Date();
  await platform.fillFloats();
  const all = (["KE", "UG", "TZ", "MW", "BW"] as const).flatMap(railsOf);
  await platform.misbehave(all, CHAOS);
});
afterAll(async () => {
  await platform.close();
});

/** How many attempts of a batch are in this state, where they are counted. */
async function attempts(batchId: string, where: string): Promise<number> {
  const { rows } = await platform.db["payout-svc"].query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM transfer_attempts a
       JOIN transfers t ON t.id = a.transfer_id WHERE t.batch_id = $1 AND ${where}`,
    [batchId],
  );
  return rows[0]?.count ?? 0;
}
const AT_THE_RAIL = "a.status = 'submitted'";
const IN_HAND = "a.status = 'queued' AND a.published_at IS NOT NULL";
const several = (batchId: string, where: string, least = 5) =>
  until(
    `${String(least)} payments with ${where}`,
    async () => {
      const found = await attempts(batchId, where);
      return found >= least && found;
    },
    { everyMs: 20 },
  );
const unsent = async (name: "payout-svc" | "ledger-svc") => {
  const { rows } = await platform.db[name].query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM outbox WHERE published_at IS NULL",
  );
  return rows[0]?.count ?? 0;
};

interface Scenario {
  name: string;
  country: Programme["country"];
  /** Breaks something while the batch is under way, and mends it. */
  strike: (batchId: string) => Promise<void>;
}
const scenarios: Scenario[] = [
  {
    name: "every rail misbehaves",
    country: "KE",
    strike: () => Promise.resolve(),
  },
  {
    name: "payout-svc dies, three times, while rails have its payments",
    country: "UG",
    async strike(batchId) {
      for (let n = 0; n < 3; n++) {
        await several(batchId, AT_THE_RAIL);
        await platform.kill("payout-svc");
        // Sent, and nobody wrote down what came of it: the case of §8.3.
        expect(await attempts(batchId, AT_THE_RAIL)).toBeGreaterThan(0);
        await platform.start("payout-svc");
      }
    },
  },
  {
    name: "ledger-svc dies, twice, while it books, and is away for a while",
    country: "TZ",
    async strike(batchId) {
      for (let n = 0; n < 2; n++) {
        await until(
          "the ledger to be booking",
          async () => {
            const { confirmed = 0, booked = 0 } = await platform.progress(batchId);
            return confirmed > 0 && booked > 10 * n;
          },
          { everyMs: 20 },
        );
        await platform.kill("ledger-svc");
        const { booked: before = 0 } = await platform.progress(batchId);
        await sleep(10_000);
        // Beneficiaries are paid all the same, and nothing is booked by anybody else.
        const { booked: after = 0, confirmed = 0 } = await platform.progress(batchId);
        expect(after - before).toBeLessThanOrEqual(8);
        expect(confirmed).toBeGreaterThan(0);
        await platform.start("ledger-svc");
      }
    },
  },
  {
    name: "the outbox relays die while Kafka does not answer them",
    country: "MW",
    async strike(batchId) {
      await several(batchId, AT_THE_RAIL);
      await platform.kafka.pause();
      try {
        // Long enough for both relays to have sent something, and to have no answer.
        await sleep(5000);
        await Promise.all([platform.kill("payout-svc"), platform.kill("ledger-svc")]);
        expect(await unsent("payout-svc")).toBeGreaterThan(0);
      } finally {
        await platform.kafka.unpause();
      }
      await Promise.all([platform.start("payout-svc"), platform.start("ledger-svc")]);
    },
  },
  {
    name: "the RabbitMQ consumer dies with commands in hand, and then RabbitMQ",
    country: "BW",
    async strike(batchId) {
      await several(batchId, IN_HAND, 20);
      await platform.kill("payout-svc");
      expect(await attempts(batchId, IN_HAND)).toBeGreaterThan(0);
      await platform.start("payout-svc");
      await several(batchId, IN_HAND, 20);
      await platform.rabbit.down();
      await sleep(5000);
      await platform.rabbit.up();
    },
  },
  {
    name: "everything else dies in turn, and the rails too",
    country: "KE",
    async strike(batchId) {
      for (const name of ["registry-svc", "vault-svc", "audit-svc", "rail-simulator"] as const) {
        await several(batchId, AT_THE_RAIL, 1);
        await platform.kill(name);
        await sleep(2000);
        await platform.start(name);
      }
    },
  },
];

/** Each batch is struck in its turn. What then has to wait, waits together. */
const batches = new Map<string, { programme: Programme; batchId: string }>();

describe("in the middle of a batch", () => {
  it.each(scenarios)("$name", async ({ name, country, strike }) => {
    const programme = await platform.programme(name.slice(0, 80), country, PEOPLE);
    const batchId = await platform.pay(programme);
    batches.set(name, { programme, batchId });
    await strike(batchId);
    // It goes on: more are paid than when we struck.
    const { booked: then = 0 } = await platform.progress(batchId);
    await until("the batch to go on", async () => {
      const { booked = 0 } = await platform.progress(batchId);
      return booked > then;
    });
  });
});

describe("in the end", () => {
  it.each(scenarios)("everybody is paid once, or a person knows why not: $name", async (which) => {
    const batch = batches.get(which.name);
    if (batch === undefined) throw new Error("this batch was never made");
    const progress = await settled(platform, batch.batchId, TO_THE_END);
    const { people, ...found } = await checkPayments(platform, batch.programme, batch.batchId);
    expect(people).toBe(PEOPLE);
    expect(found).toEqual(ALL_WELL);
    const { booked = 0, manual_review: review = 0, ...rest } = progress;
    expect(rest).toEqual({});
    expect(booked + review).toBe(PEOPLE);
    process.stdout.write(
      `${which.name}: ${String(review)} for a person, ${JSON.stringify(await platform.reviews(batch.batchId))}\n`,
    );
    // Numbers nobody has, and what failed three times: a few, never most.
    expect(review).toBeLessThan(PEOPLE / 5);
    const { status } = await platform.ask(
      "auditor",
      "payout-svc",
      "GET",
      `/batches/${batch.batchId}`,
    );
    if (review > 0) expect(status).toBe("dispatching");
    else await until("the batch to be completed", () => completed(batch.batchId));
  });
  const completed = async (id: string) =>
    (await platform.ask("auditor", "payout-svc", "GET", `/batches/${id}`))["status"] ===
    "completed";

  it("went wrong in every way it was meant to", async () => {
    const all = [...batches.values()];
    const many = async (where: string) =>
      (await Promise.all(all.map(({ batchId }) => attempts(batchId, where)))).reduce(
        (sum, n) => sum + n,
        0,
      );
    expect(await many("a.asks > 0")).toBeGreaterThan(50);
    expect(await many("a.number > 1")).toBeGreaterThan(5);
    expect(await many("a.status = 'failed'")).toBeGreaterThan(20);
    // Asked about, and it had been paid: sent again, it would have been paid twice.
    expect(await many("a.asks > 0 AND a.status = 'confirmed'")).toBeGreaterThan(20);
  });

  it("no rail was paid through by anybody else, or faster than it allows", async () => {
    expect(await strangers(platform)).toEqual([]);
    expect(await overrun(platform)).toEqual([]);
  });

  it("the books balance", async () => {
    expect(await checkBooks(platform)).toEqual(BOOKS_RIGHT);
  });

  it("the audit chain is whole, and holds every event once", async () => {
    for (const { name, wrote, inTheChain } of await auditTrail(platform, 10 * 60_000)) {
      expect(wrote, name).toBeGreaterThan(0);
      expect(inTheChain, name).toBe(wrote);
    }
    expect(await platform.ask("auditor", "audit-svc", "GET", "/audit/verify")).toMatchObject({
      status: "intact",
    });
  });

  it("showed on every dashboard, and fired the alerts it should, and no money alert", async () => {
    // Not in this platform: recon-svc and donation-svc.
    const elsewhere = new Set(["uplifta-reconciliation", "Donation API p95, our own time"]);
    const folder = new URL("../../../infra/grafana/dashboards/", import.meta.url);
    const empty: string[] = [];
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".json"))) {
      const { uid, panels } = JSON.parse(readFileSync(new URL(file, folder), "utf8")) as {
        uid: string;
        panels: { title: string; targets: { expr: string }[] }[];
      };
      if (elsewhere.has(uid)) continue;
      for (const { title, targets } of panels) {
        if (elsewhere.has(title)) continue;
        for (const { expr } of targets) {
          const series = await platform.prometheus.queryRange(
            expr.replaceAll("$rail", ".+"),
            began,
            30,
          );
          const seen = series.some(({ values }) => values.some(([, value]) => value !== "NaN"));
          if (!seen) empty.push(`${uid}: ${title}`);
        }
      }
    }
    expect(empty).toEqual([]);

    const fired = await platform.prometheus.fired(began);
    const names = new Set(fired.map(({ alertname }) => alertname));
    const seenAlerts = new Set(
      fired.map(({ alertname, job, rail, queue }) =>
        [alertname, job ?? rail ?? queue].filter(Boolean).join(" "),
      ),
    );
    process.stdout.write(`alerts the chaos run fired:\n  ${[...seenAlerts].sort().join("\n  ")}\n`);
    // Every service that was killed was seen to start again.
    const restarted = new Set(
      fired.filter(({ alertname }) => alertname === "ServiceRestarted").map(({ job }) => job),
    );
    for (const name of [
      "payout-svc",
      "ledger-svc",
      "registry-svc",
      "vault-svc",
      "audit-svc",
      "rail-simulator",
    ]) {
      expect(restarted, name).toContain(name);
    }
    // Nobody was paid twice, and the books and the audit trail were never in doubt.
    for (const name of [
      "DoublePayment",
      "LedgerBooksWrong",
      "AuditChainBroken",
      "NightlyCheckLate",
    ]) {
      expect(names, name).not.toContain(name);
    }
  });

  it("no service stopped by itself, and no log holds anybody's number", async () => {
    expect(platform.exits()).toEqual([]);
    expect(await numbersInLogs(platform)).toEqual([]);
  });
});
