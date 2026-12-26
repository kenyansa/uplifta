// What the tests of sending money share: a real Postgres, RabbitMQ and Redis,
// and rails that do what a test tells them to. Importing it sets all of it up.
import type { Role } from "@uplifta/auth";
import { createTestAuth, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7, type Rail } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger, type Logger } from "@uplifta/logger";
import { money, type FxRate } from "@uplifta/money";
import { simulatedRail, type PayoutOrder, type PayoutRail } from "@uplifta/rails";
import { startRounds, type App } from "@uplifta/service";
import { createTestDatabase, startRabbitMq } from "@uplifta/test-utils";
import { connect } from "amqplib";
import { afterAll, afterEach, beforeAll, beforeEach, expect, inject, vi } from "vitest";
import { secureRabbit } from "../../../scripts/lib/broker-access.ts";
import { buildApp } from "../src/app.ts";
import { deadQueueOf, queueOf, startCommandQueue, type CommandQueue } from "../src/commands.ts";
import { createWorker, dispatchRound } from "../src/dispatch.ts";
import { Refusal } from "../src/http.ts";
import { createPace, type Pace } from "../src/pace.ts";
import type { Payee } from "../src/peers.ts";
import { migrationSets } from "../src/server.ts";

export const SECRET = "a secret for tests that is long enough";
export const PHONE = "+254712345678";
export const AMOUNT = money(300_000n, "KES");
export const lines: string[] = [];
export const logger: Logger = createLogger({
  service: "payout-svc",
  destination: { write: (line: string) => lines.push(line) },
});

export type Answer = Awaited<ReturnType<PayoutRail["submit"]>>;
export type Said = Awaited<ReturnType<PayoutRail["queryStatus"]>>;
/** A rail that keeps count, and does what it is told. */
export function scripted(name: Rail) {
  const rail = {
    orders: [] as PayoutOrder[],
    perSecond: 1000,
    /** Who we are to it. */
    account: "test",
    answer: (order: PayoutOrder): Answer | Promise<Answer> => ({
      state: "paid",
      railId: `R${order.reference.replaceAll("-", "").slice(0, 11)}`,
      amount: order.amount,
    }),
    /** What it says when it is asked about a payment. */
    asked: [] as string[],
    say: (_reference: string): Said | Promise<Said> => ({ state: "pending" }),
  };
  const real = simulatedRail(name, {
    baseUrl: "http://127.0.0.1:1",
    secret: SECRET,
    callbackBaseUrl: "http://127.0.0.1:1/rail-callbacks",
  });
  const adapter: PayoutRail = {
    ...real,
    get account() {
      return rail.account;
    },
    limits: () => ({ ...real.limits(), perSecond: rail.perSecond }),
    submit: async (order) => {
      rail.orders.push(order);
      return rail.answer(order);
    },
    queryStatus: async ({ reference }) => {
      rail.asked.push(reference);
      return rail.say(reference);
    },
  };
  return Object.assign(rail, { adapter });
}

export let broker: Awaited<ReturnType<typeof startRabbitMq>>;
export let auth: TestAuth;
export let pool: Pool;
export let pace: Pace;
export let app: App;
export let mpesa: ReturnType<typeof scripted>;
export let airtel: ReturnType<typeof scripted>;
export let rails: Map<Rail, PayoutRail>;
export const people = new Map<string, Payee>();
/** How long to wait for a callback, and for a clear answer. */
export const patience = { callbackWithinS: 120, reviewAfterMs: 3_600_000 };
export const registry = {
  down: false,
  payee(_cycle: string, id: string): Promise<Payee | null> {
    if (registry.down) return Promise.reject(new Error("registry down"));
    return Promise.resolve(people.get(id) ?? null);
  },
};
export const vault = {
  opened: [] as string[],
  refuses: false,
  open(token: string, _reason: string): Promise<string> {
    if (vault.refuses) return Promise.reject(new Refusal("vault-svc", "not_found"));
    vault.opened.push(token);
    return Promise.resolve(PHONE);
  },
};

/** The service's own user, which may touch only what is called `payout.` (ADR-0016). */
export const letIn = () => secureRabbit(broker.ctl, "for tests");
export const ownUrl = () => broker.urlFor("payout-svc", "for tests");

beforeAll(async () => {
  broker = await startRabbitMq();
  await letIn();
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

export const queues: CommandQueue[] = [];
/** One copy of the service: it takes commands. */
export async function startCopy(): Promise<CommandQueue> {
  const queue = startCommandQueue({
    url: ownUrl(),
    logger,
    rails: new Map([...rails.keys()].map((rail) => [rail, 30])),
    handle: createWorker({
      pool,
      logger,
      rails,
      registry,
      vault,
      pace,
      reviewAfterMs: patience.reviewAfterMs,
    }),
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
    "TRUNCATE rail_reports, transfer_resolutions, payout_stops, transfer_attempts, transfers, batch_approvals, payout_batches, outbox",
  );
  const connection = await connect(broker.url);
  const channel = await connection.createChannel();
  for (const rail of ["mpesa-ke", "airtel-ke"] as const) {
    for (const queue of [queueOf(rail), deadQueueOf(rail)]) {
      await channel.assertQueue(queue, {
        durable: true,
        ...(queue === queueOf(rail)
          ? {
              deadLetterExchange: "payout.commands.dead",
              deadLetterRoutingKey: rail,
            }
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
  Object.assign(patience, { callbackWithinS: 120, reviewAfterMs: 3_600_000 });
  lines.length = 0;
});
afterEach(async () => {
  await stopLooking();
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
});

/** A funded batch, put straight into the database: how it gets there is batches.test.ts. */
export async function funded(
  count: number,
  {
    rail = "mpesa-ke",
    programmeId = uuidV7(),
    rate = { id: "rate-1", numerator: 1n, denominator: 130n },
    fundAmount = 2308n,
  }: {
    rail?: Rail;
    programmeId?: string;
    rate?: Pick<FxRate, "id" | "numerator" | "denominator">;
    /** What each takes from the programme's fund, in cents. */
    fundAmount?: bigint;
  } = {},
) {
  const [id, cycleId] = [uuidV7(), uuidV7()];
  await pool.query(
    `INSERT INTO payout_batches (id, cycle_id, programme_id, country, amount, currency, pay_on,
       created_by, fx_rate_id, fx_numerator, fx_denominator)
     VALUES ($1, $2, $3, 'KE', $4, 'KES', '2027-01-15', 'mary', $5, $6, $7)`,
    [id, cycleId, programmeId, AMOUNT.amount, rate.id, rate.numerator, rate.denominator],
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
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'sw', $8, now())`,
      [
        transferId,
        id,
        cycleId,
        payee.beneficiaryId,
        payee.instrumentId,
        rail,
        payee.numberToken,
        fundAmount,
      ],
    );
  }
  await pool.query(
    `UPDATE payout_batches SET status = 'risk_screened', payable = $2, held = 0, total = $3,
       fund_total = $4, approvals_needed = 1 WHERE id = $1`,
    [id, count, AMOUNT.amount * BigInt(count), fundAmount * BigInt(count)],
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
export const round = (queue: Pick<CommandQueue, "publish">, window?: number) =>
  dispatchRound({
    pool,
    logger,
    commands: queue,
    callbackWithinS: () => patience.callbackWithinS,
    ...(window === undefined ? {} : { window }),
  });
let rounds: ReturnType<typeof startRounds> | undefined;
/** Looks again and again, as the service does: what was put off goes out when it is due. */
export const keepLooking = (queue: CommandQueue) => {
  rounds = startRounds(100, () => round(queue));
};
export const stopLooking = async () => {
  await rounds?.stop();
  rounds = undefined;
};
export const statuses = async (batchId?: string) => {
  const { rows } = await pool.query<{ status: string; count: number }>(
    `SELECT status, count(*)::integer AS count FROM transfers
      WHERE $1::uuid IS NULL OR batch_id = $1 GROUP BY status`,
    [batchId ?? null],
  );
  return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
};
export const settles = (expected: Record<string, number>, batchId?: string) =>
  expect.poll(() => statuses(batchId), { timeout: 20_000 }).toEqual(expected);
export const onlyOne = async () => {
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
export async function depth(queue: string): Promise<number> {
  const connection = await connect(broker.url);
  const channel = await connection.createChannel();
  const { messageCount } = await channel.checkQueue(queue);
  await connection.close();
  return messageCount;
}

/** What the tests look at in an answer; each has some of it. */
export interface Body {
  code?: string;
  status: string;
  decision: string | null;
  stop_id: string;
  stops: { subject: string }[];
  transfers: { transfer_id: string; reason: string }[];
  next: string | null;
}
export interface Who {
  id: string;
  roles: Role[];
  countries?: string[];
  programmes?: string[];
}
export const approver: Who = { id: "amos", roles: ["finance_approver"] };
export async function call(who: Who, method: "GET" | "POST", url: string, payload?: object) {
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
    body: response.json<Body>(),
  };
}
