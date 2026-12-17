// Sending the money, with a real Postgres, RabbitMQ and Redis. The rails are
// stand-ins that do what a test tells them to.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Role } from "@uplifta/auth";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7, type Rail } from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { RailUnclear, simulatedRail, type PayoutOrder, type PayoutRail } from "@uplifta/rails";
import type { App } from "@uplifta/service";
import { createTestDatabase, startRabbitMq } from "@uplifta/test-utils";
import { connect } from "amqplib";
import fc from "fast-check";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import { buildApp } from "../src/app.ts";
import { deadQueueOf, queueOf, startCommandQueue, type CommandQueue } from "../src/commands.ts";
import { createWorker, dispatchRound } from "../src/dispatch.ts";
import { Refusal } from "../src/http.ts";
import { createPace, type Pace } from "../src/pace.ts";
import type { Payee } from "../src/peers.ts";
import { migrationSets } from "../src/server.ts";
import { hearFromRail } from "../src/transfers.ts";

const SECRET = "a secret for tests that is long enough";
const PHONE = "+254712345678";
const AMOUNT = money(300_000n, "KES");
const lines: string[] = [];
const logger = createLogger({
  service: "payout-svc",
  destination: { write: (line: string) => lines.push(line) },
});

type Answer = Awaited<ReturnType<PayoutRail["submit"]>>;
/** A rail that keeps count, and does what it is told. */
function scripted(name: Rail) {
  const rail = {
    orders: [] as PayoutOrder[],
    perSecond: 1000,
    answer: (order: PayoutOrder): Answer | Promise<Answer> => ({
      state: "paid",
      railId: `R${order.reference.replaceAll("-", "").slice(0, 11)}`,
      amount: order.amount,
    }),
  };
  const real = simulatedRail(name, {
    baseUrl: "http://127.0.0.1:1",
    secret: SECRET,
    callbackBaseUrl: "http://127.0.0.1:1/rail-callbacks",
  });
  const adapter: PayoutRail = {
    ...real,
    limits: () => ({ ...real.limits(), perSecond: rail.perSecond }),
    submit: async (order) => {
      rail.orders.push(order);
      return rail.answer(order);
    },
  };
  return Object.assign(rail, { adapter });
}

let broker: Awaited<ReturnType<typeof startRabbitMq>>;
let auth: TestAuth;
let pool: Pool;
let pace: Pace;
let app: App;
let mpesa: ReturnType<typeof scripted>;
let airtel: ReturnType<typeof scripted>;
let rails: Map<Rail, PayoutRail>;
const people = new Map<string, Payee>();
const registry = {
  down: false,
  payee(_cycle: string, id: string): Promise<Payee | null> {
    if (registry.down) return Promise.reject(new Error("registry down"));
    return Promise.resolve(people.get(id) ?? null);
  },
};
const vault = {
  opened: [] as string[],
  refuses: false,
  open(token: string, _reason: string): Promise<string> {
    if (vault.refuses) return Promise.reject(new Refusal("vault-svc", "not_found"));
    vault.opened.push(token);
    return Promise.resolve(PHONE);
  },
};

beforeAll(async () => {
  broker = await startRabbitMq();
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "payout_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "payout-dispatch-test", max: 40 });
  pace = createPace(inject("redisUrl"), logger);
  await vi.waitFor(() => pace.ping(), { timeout: 10_000 });
  rails = new Map();
  app = buildApp({
    version: "test",
    logger,
    pool,
    registry: {
      ...registry,
      cycle: () => Promise.reject(new Error("no")),
      payees: () => Promise.reject(new Error("no")),
    },
    ledger: {
      latestRate: () => Promise.reject(new Error("no")),
      reserve: () => Promise.reject(new Error("no")),
    },
    authenticate: auth.authenticatorOf("payout-svc"),
    rails,
    wake: () => undefined,
  });
});
afterAll(async () => {
  await app.close();
  pace.close();
  await pool.end();
  await broker.stop();
});

const queues: CommandQueue[] = [];
/** One copy of the service: it takes commands. */
async function startCopy(): Promise<CommandQueue> {
  const queue = startCommandQueue({
    url: broker.url,
    logger,
    rails: new Map([...rails.keys()].map((rail) => [rail, 30])),
    handle: createWorker({ pool, logger, rails, registry, vault, pace }),
  });
  queues.push(queue);
  await expect
    .poll(
      () =>
        queue.ping().then(
          () => "up",
          () => "down",
        ),
      { timeout: 10_000 },
    )
    .toBe("up");
  return queue;
}
beforeEach(async () => {
  await pool.query(
    "TRUNCATE payout_stops, transfer_attempts, transfers, batch_approvals, payout_batches, outbox",
  );
  const connection = await connect(broker.url);
  const channel = await connection.createChannel();
  for (const rail of ["mpesa-ke", "airtel-ke"] as const) {
    for (const queue of [queueOf(rail), deadQueueOf(rail)]) {
      await channel.assertQueue(queue, {
        durable: true,
        ...(queue === queueOf(rail)
          ? { deadLetterExchange: "payout.commands.dead", deadLetterRoutingKey: rail }
          : {}),
      });
      await channel.purgeQueue(queue);
    }
  }
  await connection.close();
  mpesa = scripted("mpesa-ke");
  airtel = scripted("airtel-ke");
  rails.clear();
  rails.set("mpesa-ke", mpesa.adapter).set("airtel-ke", airtel.adapter);
  people.clear();
  registry.down = vault.refuses = false;
  vault.opened = [];
  lines.length = 0;
});
afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
});

/** A funded batch, put straight into the database: how it gets there is batches.test.ts. */
async function funded(
  count: number,
  { rail = "mpesa-ke", programmeId = uuidV7() }: { rail?: Rail; programmeId?: string } = {},
) {
  const [id, cycleId] = [uuidV7(), uuidV7()];
  await pool.query(
    `INSERT INTO payout_batches (id, cycle_id, programme_id, country, amount, currency, pay_on,
       created_by, fx_rate_id, fx_numerator, fx_denominator)
     VALUES ($1, $2, $3, 'KE', $4, 'KES', '2027-01-15', 'mary', 'rate-1', 1, 130)`,
    [id, cycleId, programmeId, AMOUNT.amount],
  );
  const transfers: string[] = [];
  for (let n = 0; n < count; n++) {
    const payee: Payee = {
      beneficiaryId: uuidV7(),
      language: "sw",
      instrumentId: uuidV7(),
      rail,
      numberToken: `tok_phone_${uuidV7().replaceAll("-", "")}`,
      bankCode: null,
      numberChangedAt: null,
    };
    people.set(payee.beneficiaryId, payee);
    const transferId = uuidV7();
    transfers.push(transferId);
    await pool.query(
      `INSERT INTO transfers (id, batch_id, cycle_id, beneficiary_id, instrument_id, rail,
         number_token, language, fund_amount, screened_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'sw', 2308, now())`,
      [transferId, id, cycleId, payee.beneficiaryId, payee.instrumentId, rail, payee.numberToken],
    );
  }
  await pool.query(
    `UPDATE payout_batches SET status = 'risk_screened', payable = $2, held = 0, total = $3,
       fund_total = $4, approvals_needed = 1 WHERE id = $1`,
    [id, count, AMOUNT.amount * BigInt(count), 2308n * BigInt(count)],
  );
  await pool.query(
    "INSERT INTO batch_approvals (batch_id, approver_id, maker_id) VALUES ($1, 'amos', 'mary')",
    [id],
  );
  for (const status of ["approved", "funded"]) {
    await pool.query("UPDATE payout_batches SET status = $2 WHERE id = $1", [id, status]);
  }
  return { id, cycleId, programmeId, transfers };
}
const round = (queue: Pick<CommandQueue, "publish">, window?: number) =>
  dispatchRound({ pool, logger, commands: queue, ...(window === undefined ? {} : { window }) });
const statuses = async (batchId?: string) => {
  const { rows } = await pool.query<{ status: string; count: number }>(
    `SELECT status, count(*)::integer AS count FROM transfers
      WHERE $1::uuid IS NULL OR batch_id = $1 GROUP BY status`,
    [batchId ?? null],
  );
  return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
};
const settles = (expected: Record<string, number>, batchId?: string) =>
  expect.poll(() => statuses(batchId), { timeout: 20_000 }).toEqual(expected);
const onlyOne = async () => {
  const { rows } = await pool.query<{
    status: string;
    reason: string | null;
    attempt: string;
    attempt_id: string;
    reference: string;
  }>(
    `SELECT t.status, t.reason, a.status AS attempt, a.id AS attempt_id, a.reference
       FROM transfers t JOIN transfer_attempts a ON a.transfer_id = t.id`,
  );
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error("none");
  return row;
};
async function depth(queue: string): Promise<number> {
  const connection = await connect(broker.url);
  const channel = await connection.createChannel();
  const { messageCount } = await channel.checkQueue(queue);
  await connection.close();
  return messageCount;
}

describe("a funded batch", () => {
  it("is paid on every rail, each person once, and every step is told and audited", async () => {
    const one = await funded(40);
    const two = await funded(15, { rail: "airtel-ke" });
    await round(await startCopy());
    await settles({ confirmed: 55 });
    expect([mpesa.orders.length, airtel.orders.length]).toEqual([40, 15]);
    expect(new Set(mpesa.orders.map(({ reference }) => reference)).size).toBe(40);
    expect(mpesa.orders[0]).toMatchObject({ amount: AMOUNT, to: { phone: PHONE } });

    const { rows } = await pool.query<{ topic: string; steps: string[] }>(
      `SELECT topic, array_agg(coalesce(payload->'payload'->>'status',
                                        payload->'payload'->>'action') ORDER BY seq) AS steps
         FROM outbox WHERE message_key = $1 GROUP BY topic ORDER BY topic`,
      [one.transfers[0]],
    );
    const steps = ["funds_reserved", "risk_cleared", "submitted", "confirmed"];
    expect(rows).toEqual([
      { topic: "audit.events", steps: steps.map((step) => `payout_transfer.${step}`) },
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
      await copies[0].publish("mpesa-ke", { attemptId: id, tries: 0 });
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
    const work = createWorker({ pool, logger, rails, registry, vault, pace });
    const handled = await Promise.all(
      [...ids, ...ids].map((attemptId) => work("mpesa-ke", { attemptId, tries: 0 })),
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
      url: broker.url,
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
    await expect(again).rejects.toMatchObject({ constraint: "transfers_once_per_cycle" });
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
    await expect(second()).rejects.toMatchObject({ constraint: "transfer_attempts_live" });
    const { reference } = await onlyOne();
    await hearFromRail(
      pool,
      logger,
      { rail: "mpesa-ke", reference },
      { state: "paid", railId: "X1" },
    );
    await expect(second()).rejects.toMatchObject({ constraint: "transfer_attempts_live" });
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

interface Who {
  id: string;
  roles: Role[];
  countries?: string[];
  programmes?: string[];
}
const approver: Who = { id: "amos", roles: ["finance_approver"] };
async function call(who: Who, method: "GET" | "POST", url: string, payload?: object) {
  const token = await auth.userContext(
    { countries: ["*"], programmes: ["*"], ...who },
    "payout-svc",
  );
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  return {
    status: response.statusCode,
    body: response.json<{ code?: string; stop_id: string; stops: { subject: string }[] }>(),
  };
}
const stop = async (kind: string, subject: string, who = approver) =>
  call(who, "POST", "/stops", { stop_id: uuidV7(), kind, subject, reason: "Something is wrong" });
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
      await sleep(500);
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
    const { body } = await stop("rail", "mpesa-ke", { id: "ann", roles: ["risk_analyst"] });
    expect((await may(`/stops/${body.stop_id}/lift`)).users).toEqual(["finance_approver"]);
    const both = await lift(body.stop_id, { id: "root", roles: ["admin", "finance_approver"] });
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
    await queue.publish("mpesa-ke", { attemptId: attempt_id, tries: 0 });
    for (let n = 0; n < 3; n++) await round(queue);
    await sleep(500);
    expect(mpesa.orders).toHaveLength(1);
    expect((await onlyOne()).attempt).toBe("unknown");
  });

  it("a definite no is a failure, with its reason", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "account_not_found" });
    await round(await startCopy());
    await settles({ failed: 1 });
    expect(await onlyOne()).toMatchObject({ attempt: "failed", reason: "account_not_found" });
  });

  it("what a rail never looked at goes out again later, as the same attempt", async () => {
    await funded(1);
    const paid = mpesa.answer;
    mpesa.answer = (order) => (mpesa.orders.length < 3 ? { state: "not_sent" } : paid(order));
    await round(await startCopy());
    await settles({ confirmed: 1 });
    expect(mpesa.orders).toHaveLength(3);
    expect(new Set(mpesa.orders.map(({ reference }) => reference)).size).toBe(1);
  });

  it("waits while the registry or Redis is down, and then goes on", async () => {
    await funded(2);
    registry.down = true;
    await round(await startCopy());
    await sleep(700);
    expect(mpesa.orders).toEqual([]);
    expect(await statuses()).toEqual({ funds_reserved: 2 });
    registry.down = false;
    await settles({ confirmed: 2 });

    const gone = createPace("redis://127.0.0.1:1", createLogger({ service: "x", level: "silent" }));
    const work = createWorker({ pool, logger, rails, registry, vault, pace: gone });
    const { transfers } = await funded(1);
    await round({ publish: () => Promise.resolve() });
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM transfer_attempts WHERE transfer_id = $1",
      [transfers[0]],
    );
    const handled = await work("mpesa-ke", { attemptId: rows[0]?.id ?? "", tries: 0 });
    expect(handled).toMatchObject({ again: expect.any(Number) as number });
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
    await settles({ confirmed: 1, failed: 3 });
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
    await hear(reference, { state: "paid", railId: "A1", amount: money(1n, "KES") });
    expect(await onlyOne()).toMatchObject({ status: "manual_review", reason: "amount_mismatch" });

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
    await hear(reference, { state: "failed", code: "refused" });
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
      { state: "failed", code: "refused" } as const,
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
           failure_code = NULL, ended_at = NULL WHERE id = $1`,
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
