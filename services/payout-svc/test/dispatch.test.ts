// Sending the money, with a real Postgres, RabbitMQ and Redis. The rails are
// stand-ins that do what a test tells them to.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { RailUnclear, simulatedRail } from "@uplifta/rails";
import { connect, type Channel } from "amqplib";
import fc from "fast-check";
import { describe, expect, inject, it } from "vitest";
import { deadQueueOf, queueOf, startCommandQueue } from "../src/commands.ts";
import { createWorker } from "../src/dispatch.ts";
import { createPace } from "../src/pace.ts";
import { hearFromRail } from "../src/transfers.ts";
import {
  AMOUNT,
  PHONE,
  SECRET,
  airtel,
  app,
  approver,
  auth,
  broker,
  call,
  depth,
  funded,
  keepLooking,
  letIn,
  lines,
  logger,
  mpesa,
  onlyOne,
  ownUrl,
  pace,
  people,
  pool,
  queues,
  rails,
  registry,
  round,
  settles,
  startCopy,
  statuses,
  stopLooking,
  vault,
  type Who,
} from "./harness.ts";

/** Whether an attempt waits for a later time, and how often it was put off. */
const waits = async (id: string | undefined) => {
  const { rows } = await pool.query<{ later: boolean; unpublished: boolean; tries: number }>(
    `SELECT due_at > now() AS later, published_at IS NULL AS unpublished, tries
       FROM transfer_attempts WHERE id = $1`,
    [id],
  );
  return rows[0];
};

describe("a funded batch", () => {
  it("is paid on every rail, each person once, and every step is told and audited", async () => {
    const one = await funded(40);
    const two = await funded(15, { rail: "airtel-ke" });
    await round(await startCopy());
    await settles({ confirmed: 55 });
    expect([mpesa.orders.length, airtel.orders.length]).toEqual([40, 15]);
    expect(new Set(mpesa.orders.map(({ reference }) => reference)).size).toBe(40);
    expect(mpesa.orders[0]).toMatchObject({
      amount: AMOUNT,
      to: { phone: PHONE },
    });

    const { rows } = await pool.query<{ topic: string; steps: string[] }>(
      `SELECT topic, array_agg(coalesce(payload->'payload'->>'status',
                                        payload->'payload'->>'action') ORDER BY seq) AS steps
         FROM outbox WHERE message_key = $1 GROUP BY topic ORDER BY topic`,
      [one.transfers[0]],
    );
    const steps = ["funds_reserved", "risk_cleared", "submitted", "confirmed"];
    expect(rows).toEqual([
      {
        topic: "audit.events",
        steps: steps.map((step) => `payout_transfer.${step}`),
      },
      { topic: "payout.transfer.events", steps },
    ]);
    const batches = await pool.query("SELECT status FROM payout_batches WHERE id = ANY ($1)", [
      [one.id, two.id],
    ]);
    expect(batches.rows).toEqual([{ status: "dispatching" }, { status: "dispatching" }]);
  });

  it("no number is stored, sent through RabbitMQ or logged", async () => {
    await funded(3);
    mpesa.answer = () => Promise.reject(new RailUnclear("the rail did not answer"));
    await round(await startCopy());
    await settles({ unknown: 3 });
    const dump = await pool.query(
      `SELECT t::text FROM transfers t UNION ALL SELECT a::text FROM transfer_attempts a
       UNION ALL SELECT o::text FROM outbox o`,
    );
    expect(JSON.stringify(dump.rows) + lines.join("")).not.toContain("712345678");
  });

  it("is sent once, however many copies of the service look at it, and commands come twice", async () => {
    await funded(60);
    const copies = await Promise.all([startCopy(), startCopy(), startCopy()]);
    await Promise.all(copies.map((copy) => round(copy)));
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM transfer_attempts");
    expect(rows).toHaveLength(60);
    for (const { id } of rows) {
      await copies[0].publish("mpesa-ke", { attemptId: id });
    }
    await settles({ confirmed: 60 });
    await sleep(300);
    expect(mpesa.orders).toHaveLength(60);
  });

  it("is sent by one worker only, when two have the same command at the same moment", async () => {
    await funded(10);
    const ids: string[] = [];
    await round({
      publish: (_rail, { attemptId }) => {
        ids.push(attemptId);
        return Promise.resolve();
      },
    });
    const work = createWorker({ pool, logger, rails, registry, vault, pace, reviewAfterMs: 1 });
    const handled = await Promise.all(
      [...ids, ...ids].map((attemptId) => work("mpesa-ke", { attemptId })),
    );
    // The other one stands aside: it does not run into the database's checks.
    expect(handled).toEqual(Array(20).fill("done"));
    expect(mpesa.orders).toHaveLength(10);
    expect(await statuses()).toEqual({ confirmed: 10 });
  });

  it("never has more payments at the rail at once than it allows", async () => {
    await funded(50);
    const paid = mpesa.answer;
    let [now, most] = [0, 0];
    mpesa.answer = async (order) => {
      most = Math.max(most, ++now);
      await sleep(500);
      now--;
      return paid(order);
    };
    await round(await startCopy());
    await settles({ confirmed: 50 });
    expect(most).toBe(mpesa.adapter.limits().concurrent);
  });

  it("keeps only a window of its payments in RabbitMQ", async () => {
    await funded(30);
    const publishOnly = startCommandQueue({
      url: ownUrl(),
      logger,
      rails: new Map([["mpesa-ke", 1]]),
    });
    queues.push(publishOnly);
    await expect
      .poll(() =>
        publishOnly.ping().then(
          () => 1,
          () => 0,
        ),
      )
      .toBe(1);
    for (let n = 0; n < 3; n++) await round(publishOnly, 10);
    expect(await statuses()).toEqual({ pending: 20, funds_reserved: 10 });
    expect(await depth(queueOf("mpesa-ke"))).toBe(10);
  });
});

describe("nobody is paid twice for a cycle (§5.2)", () => {
  it("the database refuses a second payment, also after the first was made", async () => {
    const { transfers } = await funded(1);
    await round(await startCopy());
    await settles({ confirmed: 1 });
    const again = pool.query(
      `INSERT INTO transfers (id, batch_id, cycle_id, beneficiary_id, instrument_id, rail,
         number_token, language)
       SELECT $2, batch_id, cycle_id, beneficiary_id, instrument_id, rail, number_token, language
         FROM transfers WHERE id = $1`,
      [transfers[0], uuidV7()],
    );
    await expect(again).rejects.toMatchObject({
      constraint: "transfers_once_per_cycle",
    });
  });

  it("the database refuses a second attempt while one may still pay, or has", async () => {
    const { transfers } = await funded(1);
    mpesa.answer = () => ({ state: "pending" });
    await round(await startCopy());
    await settles({ accepted_by_rail: 1 });
    const second = () =>
      pool.query(
        `INSERT INTO transfer_attempts (id, transfer_id, number, rail, reference)
         VALUES ($1, $2, 2, 'mpesa-ke', $3)`,
        [uuidV7(), transfers[0], randomUUID()],
      );
    await expect(second()).rejects.toMatchObject({
      constraint: "transfer_attempts_live",
    });
    const { reference } = await onlyOne();
    await hearFromRail(
      pool,
      logger,
      { rail: "mpesa-ke", reference },
      { state: "paid", railId: "X1" },
    );
    await expect(second()).rejects.toMatchObject({
      constraint: "transfer_attempts_live",
    });
  });

  it("and steps that are not in the saga", async () => {
    const { transfers } = await funded(1);
    const jump = (to: string) =>
      pool.query("UPDATE transfers SET status = $2, reason = 'x' WHERE id = $1", [
        transfers[0],
        to,
      ]);
    for (const to of ["submitted", "confirmed", "failed"]) {
      await expect(jump(to), to).rejects.toThrow("a transfer cannot go");
    }
    await round(await startCopy());
    await settles({ confirmed: 1 });
    for (const to of ["pending", "failed", "funds_reserved", "cancelled"]) {
      await expect(jump(to), to).rejects.toThrow("a transfer cannot go");
    }
    await expect(pool.query("UPDATE transfer_attempts SET status = 'queued'")).rejects.toThrow(
      "has ended",
    );
  });
});

const stop = async (kind: string, subject: string, who = approver) =>
  call(who, "POST", "/stops", {
    stop_id: uuidV7(),
    kind,
    subject,
    reason: "Something is wrong",
  });
const lift = (id: string, who = approver) =>
  call(who, "POST", `/stops/${id}/lift`, { reason: "It is fine again" });

describe("kill switches", () => {
  it.each(["programme", "country", "rail"])(
    "one for a %s stops new payments within seconds, while those under way finish",
    async (kind) => {
      const { programmeId } = await funded(80);
      // 20 a second, and each takes a while: some are always under way.
      mpesa.perSecond = 20;
      const paid = mpesa.answer;
      mpesa.answer = async (order) => {
        await sleep(300);
        return paid(order);
      };
      const queue = await startCopy();
      await round(queue);
      await expect.poll(() => mpesa.orders.length, { timeout: 10_000 }).toBeGreaterThan(8);

      const subject = { programme: programmeId, country: "KE", rail: "mpesa-ke" }[kind] ?? "";
      const { status, body } = await stop(kind, subject);
      expect(status).toBe(200);
      const started = mpesa.orders.length;
      // Those that looked at the switch before it was thrown may still reach the rail; on a
      // busy machine their commit and call took longer than 500 ms once.
      await sleep(2000);
      const sent = mpesa.orders.length;
      // Those that were past the switch when it was thrown: at most one for
      // each place at the rail.
      expect(sent - started).toBeLessThanOrEqual(mpesa.adapter.limits().concurrent);
      await sleep(1500);
      expect(mpesa.orders).toHaveLength(sent);
      await settles({ confirmed: sent, funds_reserved: 80 - sent });
      for (let n = 0; n < 2; n++) await round(queue);
      await sleep(500);
      expect(mpesa.orders).toHaveLength(sent);

      expect((await lift(body.stop_id)).status).toBe(200);
      mpesa.perSecond = 1000;
      await round(queue);
      await settles({ confirmed: 80 });
      expect(mpesa.orders).toHaveLength(80);
    },
    40_000,
  );

  it("one stops nothing else, and what is parked does not block others on the rail", async () => {
    const stopped = await funded(20);
    const queue = await startCopy();
    expect((await stop("programme", stopped.programmeId)).status).toBe(200);
    const other = await funded(20);
    for (let n = 0; n < 3; n++) await round(queue, 10);
    await expect
      .poll(
        async () => {
          await round(queue, 10);
          return statuses(other.id);
        },
        { timeout: 10_000 },
      )
      .toEqual({ confirmed: 20 });
    expect(await statuses(stopped.id)).toEqual({ pending: 20 });
  });

  it("many may stop, only finance approvers lift, and never with the admin role", async () => {
    const may = (url: string) =>
      whoMayCall(
        auth,
        "payout-svc",
        async (headers) =>
          (await app.inject({ method: "POST", url, headers, payload: {} })).statusCode,
      );
    expect((await may("/stops")).users.sort()).toEqual(
      ["admin", "finance_approver", "finance_maker", "programme_manager", "risk_analyst"].sort(),
    );
    const { body } = await stop("rail", "mpesa-ke", {
      id: "ann",
      roles: ["risk_analyst"],
    });
    expect((await may(`/stops/${body.stop_id}/lift`)).users).toEqual(["finance_approver"]);
    const both = await lift(body.stop_id, {
      id: "root",
      roles: ["admin", "finance_approver"],
    });
    expect([both.status, both.body.code]).toEqual([403, "admins_cannot_approve"]);
    expect((await call(approver, "GET", "/stops")).body.stops).toHaveLength(1);
  });

  it("only for where somebody works", async () => {
    const ugandan: Who = { ...approver, countries: ["UG"], programmes: [] };
    for (const [kind, subject] of [
      ["country", "KE"],
      ["rail", "mpesa-ke"],
      ["programme", uuidV7()],
    ] as const) {
      expect((await stop(kind, subject, ugandan)).body.code).toBe("out_of_scope");
    }
    expect((await stop("rail", "mtn-ug", ugandan)).status).toBe(200);
    expect((await stop("rail", "cash")).status).toBe(400);
    expect((await stop("country", "FR")).status).toBe(400);
  });

  it("twice is the same stop, and all of it is audited", async () => {
    const first = await stop("country", "KE");
    const second = await stop("country", "KE");
    expect(second.body.stop_id).toBe(first.body.stop_id);
    for (let n = 0; n < 2; n++) expect((await lift(first.body.stop_id)).status).toBe(200);
    const { rows } = await pool.query<{ action: string }>(
      "SELECT payload->'payload'->>'action' AS action FROM outbox ORDER BY seq",
    );
    expect(rows.map(({ action }) => action)).toEqual(["payouts.stopped", "payouts.resumed"]);
    // Stopping again after it was lifted is a new stop.
    expect((await stop("country", "KE")).body.stop_id).not.toBe(first.body.stop_id);
  });
});

describe("when something goes wrong", () => {
  it.each([
    ["an answer that is not clear", (): Error => new RailUnclear("the rail did not answer")],
    ["an adapter that breaks", (): Error => new TypeError("undefined is not a function")],
  ])("%s means unknown, and it is never sent again", async (_what, error) => {
    await funded(1);
    mpesa.answer = () => {
      throw error();
    };
    const queue = await startCopy();
    await round(queue);
    await settles({ unknown: 1 });
    const { attempt_id } = await onlyOne();
    await queue.publish("mpesa-ke", { attemptId: attempt_id });
    for (let n = 0; n < 3; n++) await round(queue);
    await sleep(500);
    expect(mpesa.orders).toHaveLength(1);
    expect((await onlyOne()).attempt).toBe("unknown");
  });

  it("a definite no that will not pass goes to a person, with its reason", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "account_not_found" });
    await round(await startCopy());
    await settles({ manual_review: 1 });
    expect(await onlyOne()).toMatchObject({
      attempt: "failed",
      reason: "account_not_found",
    });
  });

  it("what a rail never looked at goes out again later, as the same attempt", async () => {
    await funded(1);
    const paid = mpesa.answer;
    mpesa.answer = (order) => (mpesa.orders.length < 3 ? { state: "not_sent" } : paid(order));
    keepLooking(await startCopy());
    await settles({ confirmed: 1 });
    expect(mpesa.orders).toHaveLength(3);
    expect(new Set(mpesa.orders.map(({ reference }) => reference)).size).toBe(1);
  });

  it("waits while the registry or Redis is down, and then goes on", async () => {
    await funded(2);
    registry.down = true;
    keepLooking(await startCopy());
    await sleep(700);
    expect(mpesa.orders).toEqual([]);
    expect(await statuses()).toEqual({ funds_reserved: 2 });
    registry.down = false;
    await settles({ confirmed: 2 });

    const gone = createPace("redis://127.0.0.1:1", createLogger({ service: "x", level: "silent" }));
    const work = createWorker({
      pool,
      logger,
      rails,
      registry,
      vault,
      pace: gone,
      reviewAfterMs: 1,
    });
    await stopLooking();
    const { transfers } = await funded(1);
    await round({ publish: () => Promise.resolve() });
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM transfer_attempts WHERE transfer_id = $1",
      [transfers[0]],
    );
    const handled = await work("mpesa-ke", {
      attemptId: rows[0]?.id ?? "",
    });
    expect(handled).toBe("done");
    expect(await waits(rows[0]?.id)).toEqual({ later: true, unpublished: true, tries: 1 });
    expect(mpesa.orders).toHaveLength(2);
    gone.close();
  });

  it("whoever is on hold since, or has another number, is not paid", async () => {
    await funded(4);
    const [held, moved, other] = [...people.values()];
    if (held === undefined || moved === undefined || other === undefined) throw new Error("nobody");
    // The same number, but at another bank, say.
    people.set(other.beneficiaryId, { ...other, instrumentId: uuidV7() });
    people.delete(held.beneficiaryId);
    people.set(moved.beneficiaryId, {
      ...moved,
      instrumentId: uuidV7(),
      numberToken: "tok_phone_new",
    });
    await round(await startCopy());
    await settles({ confirmed: 1, manual_review: 3 });
    expect(mpesa.orders).toHaveLength(1);
    expect(vault.opened).toHaveLength(1);
  });

  it("a number that nobody can read goes to a person and the dead-letter queue", async () => {
    await funded(1);
    vault.refuses = true;
    await round(await startCopy());
    await settles({ manual_review: 1 });
    expect(await onlyOne()).toMatchObject({ reason: "number_not_readable" });
    await expect.poll(() => depth(deadQueueOf("mpesa-ke"))).toBe(1);
    expect(mpesa.orders).toEqual([]);
  });

  it("a command from before the times were kept in Postgres is still understood", async () => {
    await funded(1);
    await round({ publish: () => Promise.resolve() });
    const { attempt_id } = await onlyOne();
    await startCopy();
    const connection = await connect(broker.url);
    const channel = await connection.createConfirmChannel();
    channel.sendToQueue(
      queueOf("mpesa-ke"),
      Buffer.from(JSON.stringify({ attempt_id, tries: 3, ask: false })),
    );
    await channel.waitForConfirms();
    await connection.close();
    await settles({ confirmed: 1 });
  });

  it("a command that cannot be read does not hold the others up", async () => {
    const connection = await connect(broker.url);
    const channel = await connection.createChannel();
    for (const junk of ["{", "{}", JSON.stringify({ attempt_id: randomUUID(), tries: 0 })]) {
      channel.sendToQueue(queueOf("mpesa-ke"), Buffer.from(junk));
    }
    await channel.close();
    await connection.close();
    await funded(1);
    await round(await startCopy());
    await settles({ confirmed: 1 });
    await expect.poll(() => depth(deadQueueOf("mpesa-ke"))).toBe(3);
  });

  it("a crash between sending and writing it down leaves it unknown, not sent again", async () => {
    await funded(1);
    const queue = await startCopy();
    mpesa.answer = () => new Promise(() => undefined);
    await round(queue);
    await settles({ submitted: 1 });
    await round(queue);
    expect(await statuses()).toEqual({ submitted: 1 });
    await pool.query("UPDATE transfer_attempts SET submitted_at = now() - interval '3 minutes'");
    await round(queue);
    expect(await statuses()).toEqual({ unknown: 1 });
    expect(mpesa.orders).toHaveLength(1);
    queues.splice(0); // Its worker waits for ever.
  });

  it("one that was put off is not sent before its time, and each time waits longer", async () => {
    await funded(1);
    registry.down = true;
    const queue = await startCopy();
    await round(queue);
    const id = (await onlyOne()).attempt_id;
    const putOff = async (tries: number) => {
      await expect.poll(() => waits(id)).toEqual({ later: true, unpublished: true, tries });
    };
    await putOff(1);
    await round(queue);
    await sleep(300);
    await putOff(1);
    for (const tries of [2, 3, 4]) {
      await pool.query("UPDATE transfer_attempts SET due_at = now()");
      await round(queue);
      await putOff(tries);
    }
    const { rows } = await pool.query<{ seconds: number }>(
      "SELECT extract(epoch FROM due_at - now())::float AS seconds FROM transfer_attempts",
    );
    // The fourth wait: 16 seconds, less at most half.
    expect(rows[0]?.seconds).toBeGreaterThan(6);
    registry.down = false;
    await pool.query("UPDATE transfer_attempts SET due_at = now()");
    await round(queue);
    await settles({ confirmed: 1 });
    expect(mpesa.orders).toHaveLength(1);
  });

  it("those put off count as in hand: an outage does not claim the whole batch", async () => {
    await funded(30);
    registry.down = true;
    const queue = await startCopy();
    for (let n = 0; n < 4; n++) {
      await round(queue, 5);
      await sleep(150);
    }
    expect(await statuses()).toEqual({ funds_reserved: 5, pending: 25 });
  });

  it("RabbitMQ loses everything while payments wait, and each is still paid once", async () => {
    await funded(12);
    registry.down = true;
    const queue = await startCopy();
    await round(queue);
    const waiting = async () =>
      (
        await pool.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM transfer_attempts WHERE tries > 0 AND published_at IS NULL",
        )
      ).rows[0]?.count;
    await expect.poll(waiting).toBe(12);
    // Every queue and exchange, as after the loss of its disk.
    await broker.reset();
    await letIn();
    registry.down = false;
    await pool.query("UPDATE transfer_attempts SET due_at = now()");
    keepLooking(queue);
    await settles({ confirmed: 12 });
    expect(mpesa.orders).toHaveLength(12);
    // Seven commands to RabbitMQ, users included, and each starts an Erlang of its own.
  }, 150_000);

  it("a command that RabbitMQ lost is sent again", async () => {
    await funded(1);
    const losing = { publish: () => Promise.resolve() };
    await round(losing);
    const queue = await startCopy();
    await round(queue);
    await sleep(300);
    expect(await statuses()).toEqual({ funds_reserved: 1 });
    await pool.query(
      `UPDATE transfer_attempts SET published_at = now() - interval '11 minutes',
         due_at = now() - interval '11 minutes'`,
    );
    await round(queue);
    await settles({ confirmed: 1 });
  });

  it("goes on by itself after RabbitMQ was away", async () => {
    const queue = await startCopy();
    await funded(20);
    mpesa.perSecond = 40;
    await round(queue);
    await expect.poll(() => mpesa.orders.length).toBeGreaterThan(2);
    await broker.dropConnections();
    await settles({ confirmed: 20 });
    expect(mpesa.orders).toHaveLength(20);
  });
});

describe("the pace of a rail", () => {
  it("is kept, by all copies of the service together", async () => {
    const other = createPace(inject("redisUrl"), logger);
    await expect
      .poll(() =>
        other.ping().then(
          () => 1,
          () => 0,
        ),
      )
      .toBe(1);
    const start = Date.now();
    const waits = await Promise.all(
      Array.from({ length: 200 }, (_, n) => (n % 2 === 0 ? pace : other).next("mtn-ug", 50)),
    );
    const elapsed = Date.now() - start;
    // 200 at 50 a second are 4 seconds' worth, less the quarter that may go at once.
    expect(Math.max(...waits)).toBeGreaterThan(3700 - elapsed);
    expect(Math.max(...waits)).toBeLessThan(3800);
    expect(waits.filter((wait) => wait === 0).length).toBeLessThan(20 + elapsed / 20);
    expect(await pace.next("airtel-ug", 50)).toBe(0);
    other.close();
  });
});

describe("news from a rail", () => {
  async function accepted(): Promise<{ reference: string }> {
    await funded(1);
    mpesa.answer = () => ({ state: "pending" });
    await round(await startCopy());
    await settles({ accepted_by_rail: 1 });
    return onlyOne();
  }
  const hear = (reference: string, news: Parameters<typeof hearFromRail>[3]) =>
    hearFromRail(pool, logger, { rail: "mpesa-ke", reference }, news);

  it("a payment of another amount, or with another's id, goes to a person", async () => {
    const { reference } = await accepted();
    await hear(reference, {
      state: "paid",
      railId: "A1",
      amount: money(1n, "KES"),
    });
    expect(await onlyOne()).toMatchObject({
      status: "manual_review",
      reason: "amount_mismatch",
    });

    await funded(1);
    mpesa.answer = () => ({ state: "paid", railId: "A1" });
    const [copy] = queues;
    if (copy === undefined) throw new Error("no copy");
    await round(copy);
    await settles({ manual_review: 2 });
    await round(copy);
    expect(await statuses()).toEqual({ manual_review: 2 });
  });

  it("money that arrives after a no goes to a person", async () => {
    const { reference } = await accepted();
    await hear(reference, { state: "failed", code: "expired" });
    expect((await onlyOne()).status).toBe("failed");
    await hear(reference, { state: "paid", railId: "A2" });
    expect(await onlyOne()).toMatchObject({
      status: "manual_review",
      reason: "paid_after_failure",
    });
  });

  it("in any order and number, what is certain stands", async () => {
    const news = fc.constantFrom(
      { state: "pending" } as const,
      { state: "paid", railId: "ONE" } as const,
      { state: "failed", code: "expired" } as const,
    );
    const { attempt_id } = await onlyOneAfter(accepted);
    await fc.assert(
      fc.asyncProperty(fc.array(news, { minLength: 1, maxLength: 6 }), async (all) => {
        const { reference } = await fresh(attempt_id);
        for (const one of all) await hear(reference, one);
        const { status, attempt } = await onlyOne();
        const certain = all.find(({ state }) => state !== "pending");
        const paid = all.some(({ state }) => state === "paid");
        if (certain === undefined)
          expect([status, attempt]).toEqual(["accepted_by_rail", "accepted_by_rail"]);
        else if (certain.state === "paid")
          expect([status, attempt]).toEqual(["confirmed", "confirmed"]);
        else expect([status, attempt]).toEqual([paid ? "manual_review" : "failed", "failed"]);
      }),
      { numRuns: 60 },
    );
  });
  const onlyOneAfter = async (first: () => Promise<unknown>) => {
    await first();
    return onlyOne();
  };
  /** The same payment, as it was when the rail took it. */
  async function fresh(attemptId: string) {
    await withTransaction(pool, async (client) => {
      await client.query("SET LOCAL session_replication_role = replica"); // No triggers.
      await client.query("UPDATE transfers SET status = 'accepted_by_rail', reason = NULL");
      await client.query(
        `UPDATE transfer_attempts SET status = 'accepted_by_rail', rail_id = NULL,
           failure_code = NULL, ended_at = NULL, ask_at = NULL WHERE id = $1`,
        [attemptId],
      );
    });
    return onlyOne();
  }

  it("comes as a callback, which must have the address we gave out", async () => {
    // The real adapter, and a rail that only notes where it has to call back.
    let callbackUrl = "";
    const provider = createServer((request, response) => {
      let body = "";
      request.on("data", (part: Buffer) => (body += part.toString("utf8")));
      request.on("end", () => {
        callbackUrl = (JSON.parse(body) as { callback_url: string }).callback_url;
        response.writeHead(202).end("{}");
      });
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    const real = simulatedRail("mpamba-mw", {
      baseUrl: `http://127.0.0.1:${String((provider.address() as AddressInfo).port)}`,
      secret: SECRET,
      callbackBaseUrl: "http://127.0.0.1:4004/rail-callbacks",
    });
    rails.set("mpamba-mw", real);
    const { transfers } = await funded(1, { rail: "mpamba-mw" });
    const reference = randomUUID();
    await round({ publish: () => Promise.resolve() });
    await pool.query("UPDATE transfer_attempts SET reference = $2 WHERE transfer_id = $1", [
      transfers[0],
      reference,
    ]);
    await real.submit({
      reference,
      amount: money(3_000_00n, "MWK"),
      to: { phone: "+265912345678" },
    });
    provider.close();

    const path = new URL(callbackUrl).pathname;
    const send = async (url: string, of: string, status = "paid") =>
      (
        await app.inject({
          method: "POST",
          url,
          payload: {
            reference: of,
            amount: { amount_minor: String(AMOUNT.amount), currency: "KES" },
            status,
            receipt: "M1",
          },
        })
      ).statusCode;
    expect(await send(`${path}0`, reference)).toBe(404);
    expect(await send(path.replace(reference, randomUUID()), reference)).toBe(404);
    expect(await send(path, randomUUID())).toBe(404);
    expect((await onlyOne()).status).toBe("funds_reserved");
    expect(await send(path, reference, "processing")).toBe(200);
    expect((await onlyOne()).status).toBe("accepted_by_rail");
    for (const status of ["paid", "paid", "processing"]) {
      expect(await send(path, reference, status)).toBe(200);
      expect((await onlyOne()).status).toBe("confirmed");
    }
    expect(lines.join("")).not.toMatch(/cbs_[0-9a-f]/);
  });
});

describe("payout-svc's user in RabbitMQ", () => {
  const as = async (work: (channel: Channel) => Promise<unknown>) => {
    const connection = await connect(ownUrl());
    connection.on("error", () => undefined);
    try {
      const channel = await connection.createChannel();
      channel.on("error", () => undefined);
      return await work(channel);
    } finally {
      await connection.close().catch(() => undefined);
    }
  };
  it("may make what is called payout., and touch nothing else", async () => {
    await as((channel) => channel.assertQueue("payout.a-test", { autoDelete: true }));
    await expect(as((channel) => channel.assertQueue("another"))).rejects.toThrow(/ACCESS.REFUSED/);
    await expect(as((channel) => channel.assertExchange("other", "direct"))).rejects.toThrow(
      /ACCESS.REFUSED/,
    );
  });
  it("needs its password", async () => {
    await expect(connect(broker.urlFor("payout-svc", "wrong"))).rejects.toThrow(/ACCESS.REFUSED/);
  });
});

describe("a copy that has to stop", () => {
  it.each([0, 20, 60, 150])("does so %i ms after it began to connect", async (ms) => {
    const queue = startCommandQueue({
      url: ownUrl(),
      logger,
      rails: new Map([["mpesa-ke", 1]]),
      handle: () => Promise.resolve("done"),
    });
    await sleep(ms);
    const stopped = await Promise.race([queue.close().then(() => "stopped"), sleep(5000, "hangs")]);
    expect(stopped).toBe("stopped");
  });
});

describe("what Prometheus is told", () => {
  /** The value of one series on /metrics, as Prometheus would read it. */
  const scrape = async () => {
    const { body } = await app.inject({ method: "GET", url: "/metrics" });
    return (name: string, labels = "") => {
      const line = body
        .split("\n")
        .find((one) => one.startsWith(`${name}{${labels}`) || one.startsWith(`${name} `));
      return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(" ") + 1));
    };
  };

  it("counts payments by state and rail, and attempts by how they ended, from the database", async () => {
    await funded(3);
    await funded(2, { rail: "airtel-ke" });
    airtel.answer = () => ({ state: "failed", code: "account_not_found" });
    await round(await startCopy());
    await settles({ confirmed: 3, manual_review: 2 });
    await pool.query(
      "INSERT INTO payout_stops (id, kind, subject, reason, stopped_by) VALUES ($1, 'rail', 'mtn-ug', 'test', 'amos')",
      [uuidV7()],
    );
    const read = await scrape();
    expect(read("payout_transfers", 'rail="mpesa-ke",status="confirmed"')).toBe(3);
    expect(read("payout_transfers", 'rail="airtel-ke",status="manual_review"')).toBe(2);
    // Every rail and state is there, at 0 where there is nothing.
    expect(read("payout_transfers", 'rail="orange-bw",status="unknown"')).toBe(0);
    expect(read("payout_attempts_ended", 'rail="mpesa-ke",outcome="confirmed"')).toBe(3);
    expect(read("payout_attempts_ended", 'rail="airtel-ke",outcome="failed"')).toBe(2);
    expect(read("payout_unknown_oldest_seconds", 'rail="mpesa-ke"')).toBe(0);
    expect(read("payout_paid_more_than_once")).toBe(0);
    expect(read("payout_stops_active", 'kind="rail"')).toBe(1);
  });

  it("says how long an unknown outcome has waited", async () => {
    await funded(1);
    mpesa.answer = () => Promise.reject(new RailUnclear("the rail did not answer"));
    await round(await startCopy());
    await settles({ unknown: 1 });
    await pool.query(
      "UPDATE transfer_attempts SET submitted_at = now() - interval '40 minutes' WHERE status = 'unknown'",
    );
    const read = await scrape();
    expect(read("payout_unknown_oldest_seconds", 'rail="mpesa-ke"')).toBeGreaterThan(2399);
  });
});
