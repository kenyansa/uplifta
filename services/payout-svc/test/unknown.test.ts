// When nobody knows whether the money moved (spec §8.3, ADR-0005).
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7, type Rail } from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { RailUnclear, simulatedAirtelCallback, simulatedRails } from "@uplifta/rails";
import { startRounds, type App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp as buildSimulator } from "../../rail-simulator/src/app.ts";
import { migrationSets as simulatorSets } from "../../rail-simulator/src/server.ts";
import type { Command, CommandQueue } from "../src/commands.ts";
import { createWorker } from "../src/dispatch.ts";
import { hearFromRail } from "../src/transfers.ts";
import {
  SECRET,
  app,
  approver,
  auth,
  call,
  funded,
  logger,
  mpesa,
  onlyOne,
  pace,
  patience,
  pool,
  rails,
  registry,
  round,
  settles,
  startCopy,
  statuses,
  vault,
  type Who,
} from "./harness.ts";

const unclear = () => Promise.reject(new RailUnclear("the rail did not answer"));
/**
 * Lets questions to the rail through and holds what would send money. One round
 * does both, so a fast worker would otherwise have sent the new attempt before
 * a test could see it waiting.
 */
const holdSends = (queue: CommandQueue) => {
  const held: Parameters<CommandQueue["publish"]>[] = [];
  return {
    held,
    publish: (...command: Parameters<CommandQueue["publish"]>) => {
      if (command[1].ask === true) return queue.publish(...command);
      held.push(command);
      return Promise.resolve();
    },
    release: async () => {
      for (const command of held) await queue.publish(...command);
    },
  };
};
/** The rail is asked about the failure, a new attempt waits, and only then it goes out. */
const askThenRetry = async (queue: CommandQueue) => {
  const holding = holdSends(queue);
  await round(holding);
  await settles({ funds_reserved: 1 });
  await holding.release();
  await round(queue);
};
/** As if this much time had gone by. */
const later = (minutes: number) =>
  pool.query(
    `UPDATE transfer_attempts SET
       submitted_at = submitted_at - $1 * interval '1 minute',
       ask_at = ask_at - $1 * interval '1 minute'`,
    [minutes],
  );
const attempts = async () => {
  const { rows } = await pool.query<{
    id: string;
    number: number;
    status: string;
    reference: string;
    failure_code: string | null;
    rail_id: string | null;
  }>(
    `SELECT id, number, status, reference, failure_code, rail_id FROM transfer_attempts
      ORDER BY transfer_id, number`,
  );
  return rows;
};
const transferId = async () =>
  (await pool.query<{ id: string }>("SELECT id FROM transfers")).rows[0]?.id ?? "";

describe("with the real simulator", () => {
  let simulatorPool: Pool;
  let simulator: App;
  let stopCallbacks: () => Promise<void>;
  let simulated: ReturnType<typeof simulatedRails>;
  beforeAll(async () => {
    const callbackBaseUrl = `${await app.listen({ host: "127.0.0.1", port: 0 })}/rail-callbacks`;
    const url = await createTestDatabase(inject("pgUrl"), "rail_simulator");
    await migrate({ url, sets: simulatorSets });
    simulatorPool = createPool({ url, applicationName: "rail-simulator-test" });
    const made = buildSimulator({
      version: "test",
      logger,
      pool: simulatorPool,
      authenticate: auth.authenticatorOf("rail-simulator"),
      secret: SECRET,
      callbackOrigin: new URL(callbackBaseUrl).origin,
      airtelCallback: (rail) => simulatedAirtelCallback(rail, callbackBaseUrl, SECRET),
    });
    simulator = made.app;
    const baseUrl = await simulator.listen({ host: "127.0.0.1", port: 0 });
    const rounds = startRounds(50, () => made.simulator.callBack());
    stopCallbacks = () => rounds.stop();
    simulated = simulatedRails({
      baseUrl,
      secret: SECRET,
      callbackBaseUrl,
      timeoutMs: 1000,
    });
  });
  afterAll(async () => {
    await stopCallbacks();
    await simulator.close();
    await simulatorPool.end();
  });

  const behave = async (rail: Rail, settings: object) => {
    await simulatorPool.query(
      `INSERT INTO rail_settings (rail, settings, version) VALUES ($1, $2, 1)
       ON CONFLICT (rail) DO UPDATE SET settings = EXCLUDED.settings`,
      [rail, { settle_ms: 100, ...settings }],
    );
  };
  /** What the simulator really did with the money. */
  const paidOut = async () => {
    const { rows } = await simulatorPool.query<{
      outcome: string;
      reference: string;
    }>("SELECT outcome, reference FROM payments WHERE outcome = 'paid'");
    return rows.map(({ reference }) => reference);
  };
  const begin = async (rail: Rail) => {
    await simulatorPool.query("TRUNCATE payments CASCADE");
    const adapter = simulated.get(rail);
    if (adapter === undefined) throw new Error("no such rail");
    rails.clear();
    rails.set(rail, adapter);
  };

  // One is asked and answers; the other answers with a callback.
  it.each<Rail>(["airtel-ke", "mpesa-ke"])(
    "%s times out after it took the payments: each arrives once, and ends confirmed",
    async (rail) => {
      await begin(rail);
      await behave(rail, { lost_answers: 100, lost_callbacks: 100 });
      await funded(5, { rail });
      const queue = await startCopy();
      await round(queue);
      await settles({ unknown: 5 });
      expect(await paidOut()).toHaveLength(5);

      await behave(rail, {});
      await later(3);
      await round(queue);
      await settles({ confirmed: 5 });
      for (let n = 0; n < 3; n++) await round(queue);
      await sleep(500);
      const made = await attempts();
      expect(made).toHaveLength(5);
      expect((await paidOut()).sort()).toEqual(made.map(({ reference }) => reference).sort());
    },
  );

  it.each<Rail>(["airtel-ke", "mpesa-ke"])(
    "%s really failed: exactly one new attempt, and it arrives",
    async (rail) => {
      await begin(rail);
      await behave(rail, { insufficient_float: 100 });
      await funded(1, { rail });
      const queue = await startCopy();
      await round(queue);
      await settles({ failed: 1 });
      await behave(rail, {});
      // Not at once: first the rail has to say it again.
      await round(queue);
      await sleep(300);
      expect(await attempts()).toHaveLength(1);

      await later(3);
      await round(queue);
      await expect.poll(async () => (await attempts()).length, { timeout: 10_000 }).toBe(2);
      await round(queue);
      await settles({ confirmed: 1 });
      await later(60);
      for (let n = 0; n < 3; n++) await round(queue);
      const [first, second, ...more] = await attempts();
      expect(first?.status).toBe("failed");
      expect([second?.status, more]).toEqual(["confirmed", []]);
      expect(second?.reference).not.toBe(first?.reference);
      expect(await paidOut()).toEqual([second?.reference]);
    },
  );

  it("a rail that says why only when it is asked: no such account goes to a person", async () => {
    await begin("airtel-ke");
    await behave("airtel-ke", { unknown_accounts: 100 });
    await funded(1, { rail: "airtel-ke" });
    const queue = await startCopy();
    await round(queue);
    await settles({ failed: 1 });
    expect((await onlyOne()).reason).toBe("refused");
    await later(3);
    await round(queue);
    await settles({ manual_review: 1 });
    expect((await onlyOne()).reason).toBe("account_not_found");
  });

  it("a request that never reached the rail is sent again only once that is certain", async () => {
    await begin("airtel-ke");
    await behave("airtel-ke", { lost_requests: 100 });
    await funded(1, { rail: "airtel-ke" });
    const queue = await startCopy();
    await round(queue);
    await settles({ unknown: 1 });
    await behave("airtel-ke", {});
    // "Never heard of it", a moment after we sent it, may mean "not yet".
    await round(queue);
    await expect
      .poll(async () => (await pool.query("SELECT FROM transfer_attempts WHERE asks > 0")).rowCount)
      .toBe(1);
    await sleep(300);
    expect(await statuses()).toEqual({ unknown: 1 });

    await later(35);
    await round(queue);
    await settles({ failed: 1 });
    await later(3);
    await round(queue);
    await expect.poll(async () => (await attempts()).length, { timeout: 10_000 }).toBe(2);
    await round(queue);
    await settles({ confirmed: 1 });
    expect(await paidOut()).toHaveLength(1);
  });
});

describe("the sweeper", () => {
  it("asks when a callback is overdue, and not before", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "pending" });
    mpesa.say = () => ({ state: "paid", railId: "P1" });
    const queue = await startCopy();
    await round(queue);
    await settles({ accepted_by_rail: 1 });
    await round(queue);
    await sleep(200);
    expect([await statuses(), mpesa.asked]).toEqual([{ accepted_by_rail: 1 }, []]);
    await later(3);
    await round(queue);
    await settles({ confirmed: 1 });
    expect(mpesa.asked).toHaveLength(1);
  });

  it.each([
    ["does not answer", unclear],
    ["is still working on it", () => ({ state: "pending" as const })],
    ["will call back, and does not", () => ({ state: "asked" as const })],
  ])("while a rail %s nothing is sent, and after the window a person gets it", async (_, say) => {
    await funded(1);
    mpesa.answer = unclear;
    mpesa.say = say;
    const queue = await startCopy();
    await round(queue);
    await settles({ unknown: 1 });
    for (let n = 1; n <= 3; n++) {
      await round(queue);
      await expect.poll(() => mpesa.asked.length).toBe(n);
      await sleep(100);
      expect(await statuses()).toEqual({ unknown: 1 });
      // Not at once again, but after a while.
      await round(queue);
      await sleep(100);
      expect(mpesa.asked).toHaveLength(n);
      await later(26);
    }
    await round(queue);
    await settles({ manual_review: 1 });
    expect((await onlyOne()).reason).toBe("still_unknown");
    await later(600);
    for (let n = 0; n < 3; n++) await round(queue);
    await sleep(200);
    expect([mpesa.orders.length, mpesa.asked.length]).toEqual([1, 4]);
  });

  it.each(["unknown", "failed"])(
    "another account is not asked about one that is %s: its 'not found' would pay twice",
    async (state) => {
      await funded(1);
      mpesa.answer =
        state === "unknown"
          ? unclear
          : () => ({ state: "failed" as const, code: "insufficient_float" as const });
      mpesa.say = () => ({ state: "failed", code: "not_received" });
      const queue = await startCopy();
      await round(queue);
      await settles({ [state]: 1 });
      const { rows } = await pool.query("SELECT account FROM transfer_attempts");
      expect(rows).toEqual([{ account: "test" }]);

      // The rail is now the sandbox, or has a new API user.
      mpesa.account = "another";
      await later(30);
      await round(queue);
      await sleep(300);
      expect([await statuses(), mpesa.asked]).toEqual([{ [state]: 1 }, []]);
      await later(60);
      await round(queue);
      await settles({ manual_review: 1 });
      expect([mpesa.orders.length, mpesa.asked.length]).toEqual([1, 0]);
    },
  );

  it("asks again soon when a crash or RabbitMQ swallowed the question", async () => {
    mpesa.answer = unclear;
    const queue = await startCopy();
    await funded(1);
    await round(queue);
    await settles({ unknown: 1 });
    // Written down as asked, and nobody ever hears of it.
    await round({ publish: () => Promise.resolve() });
    const asks = async () =>
      (await pool.query<{ asks: number }>("SELECT asks FROM transfer_attempts")).rows[0]?.asks;
    await later(9);
    await round(queue);
    await sleep(300);
    expect(await asks()).toBe(0);
    await later(2);
    await round(queue);
    await expect.poll(asks).toBe(1);
  });

  it("waits longer each time before it asks again, whoever asks", async () => {
    mpesa.answer = unclear;
    mpesa.say = unclear;
    await funded(1);
    await round(await startCopy());
    await settles({ unknown: 1 });
    const wait = async () =>
      (
        await pool.query<{ tries: number; seconds: number }>(
          `SELECT ask_tries AS tries, extract(epoch FROM ask_at - now())::float AS seconds
             FROM transfer_attempts`,
        )
      ).rows[0];
    for (const tries of [1, 2, 3]) {
      // Another copy each time: the count is not in anybody's memory.
      await pool.query("UPDATE transfer_attempts SET ask_at = now()");
      await round(await startCopy());
      await expect.poll(async () => (await wait())?.tries).toBe(tries);
      const longest = 30 * 2 ** (tries - 1);
      const { seconds = 0 } = (await wait()) ?? {};
      expect(seconds).toBeGreaterThan(longest / 2 - 5);
      expect(seconds).toBeLessThanOrEqual(longest);
    }
    expect(mpesa.orders).toHaveLength(1);
  });

  it("a kill switch does not keep us from asking, only from sending", async () => {
    await funded(2);
    mpesa.answer = unclear;
    const queue = await startCopy();
    await round(queue);
    await settles({ unknown: 2 });
    const body = {
      stop_id: uuidV7(),
      kind: "country",
      subject: "KE",
      reason: "Trouble",
    };
    const { body: stop } = await call(approver, "POST", "/stops", body);
    const [paid] = mpesa.orders;
    mpesa.say = (reference) =>
      reference === paid?.reference
        ? { state: "paid", railId: "P1" }
        : { state: "failed", code: "not_received" };
    await round(queue);
    await settles({ confirmed: 1, failed: 1 });
    await later(3);
    await round(queue);
    await settles({ confirmed: 1, funds_reserved: 1 });
    await round(queue);
    await sleep(300);
    expect(mpesa.orders).toHaveLength(2);

    await call(approver, "POST", `/stops/${stop.stop_id}/lift`, {
      reason: "It is over",
    });
    mpesa.answer = () => ({ state: "paid", railId: "P2" });
    await round(queue);
    await settles({ confirmed: 2 });
    expect(mpesa.orders).toHaveLength(3);
  });

  it("a failure that is only repeated, or is an old attempt's, starts nothing new", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "expired" });
    mpesa.say = () => ({ state: "failed", code: "expired" });
    const queue = await startCopy();
    await round(queue);
    await settles({ failed: 1 });
    const again = () =>
      hearFromRail(
        pool,
        logger,
        { rail: "mpesa-ke", reference: mpesa.orders[0]?.reference ?? "" },
        { state: "failed", code: "expired" },
      );
    // Nobody has asked the rail yet.
    await again();
    expect(await attempts()).toHaveLength(1);

    await later(3);
    await askThenRetry(queue);
    await settles({ failed: 1 });
    expect(mpesa.orders).toHaveLength(2);
    // The second has failed too, and the rail was not asked about that one.
    await again();
    expect(await attempts()).toHaveLength(2);
  });

  it("gives a payment to a person after three attempts", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "insufficient_float" });
    mpesa.say = () => ({ state: "failed", code: "insufficient_float" });
    const queue = await startCopy();
    await round(queue);
    for (let n = 1; n < 3; n++) {
      await expect.poll(() => mpesa.orders.length, { timeout: 10_000 }).toBe(n);
      await settles({ failed: 1 });
      await later(10);
      await askThenRetry(queue);
    }
    await settles({ manual_review: 1 });
    expect(mpesa.orders).toHaveLength(3);
  });

  it("does not send again if the rail, asked about a failure, says it paid", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "expired" });
    mpesa.say = () => ({ state: "paid", railId: "P1" });
    const queue = await startCopy();
    await round(queue);
    await settles({ failed: 1 });
    await later(3);
    await round(queue);
    await settles({ manual_review: 1 });
    expect(await onlyOne()).toMatchObject({ reason: "paid_after_failure" });
    expect(mpesa.orders).toHaveLength(1);
  });

  it.each(["queued", "sent"])(
    "a rail that pays the first attempt when the second is %s: a person gets it",
    async (when) => {
      await funded(1);
      mpesa.answer = () => ({ state: "failed", code: "expired" });
      mpesa.say = () => ({ state: "failed", code: "expired" });
      const queue = await startCopy();
      await round(queue);
      await settles({ failed: 1 });
      await later(3);
      mpesa.answer = () => ({ state: "pending" });
      const holding = holdSends(queue);
      await round(holding);
      await settles({ funds_reserved: 1 });
      await round(holding);
      expect(holding.held).toHaveLength(1);
      if (when === "sent") {
        await holding.release();
        await settles({ accepted_by_rail: 1 });
      }
      const reference = mpesa.orders[0]?.reference ?? "";
      const news = { state: "paid", railId: "LATE" } as const;
      await hearFromRail(pool, logger, { rail: "mpesa-ke", reference }, news);
      expect(await statuses()).toEqual({ manual_review: 1 });
      // Only now does the worker get it, and it must not send it.
      if (when === "queued") await holding.release();
      for (let n = 0; n < 3; n++) await round(queue);
      await sleep(200);
      expect(mpesa.orders).toHaveLength(when === "sent" ? 2 : 1);
      // What has not left yet never will.
      expect((await attempts()).map(({ status }) => status)).toEqual([
        "failed",
        when === "sent" ? "accepted_by_rail" : "failed",
      ]);
    },
  );
});

describe("whatever a rail does", () => {
  /** What became of a request, what the rail answered, and what it says when asked. */
  const request = fc.record({
    moved: fc.boolean(),
    answer: fc.constantFrom("true", "pending", "lost"),
    calls: fc.constantFrom("never", "once", "twice"),
    asked: fc.array(fc.constantFrom("true", "pending", "lost"), {
      maxLength: 4,
    }),
  });

  it("nobody is paid twice, and nobody is left without an end", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(request, { minLength: 3, maxLength: 3 }), async (script) => {
        await pool.query("TRUNCATE transfer_resolutions, transfer_attempts, transfers CASCADE");
        mpesa.orders = [];
        await funded(1);
        const truth = new Map<string, { moved: boolean; asked: string[]; calls: string }>();
        const real = (reference: string) =>
          truth.get(reference)?.moved === true
            ? ({ state: "paid", railId: `R${reference}` } as const)
            : ({ state: "failed", code: "expired" } as const);
        const tell = (how: string, reference: string) => {
          if (how === "lost") return unclear();
          return how === "pending" ? ({ state: "pending" } as const) : real(reference);
        };
        mpesa.answer = ({ reference }) => {
          const step = script[truth.size];
          if (step === undefined) throw new Error("a fourth attempt");
          truth.set(reference, { ...step, asked: [...step.asked] });
          return tell(step.answer, reference);
        };
        mpesa.say = (reference) => tell(truth.get(reference)?.asked.shift() ?? "true", reference);

        const waiting: [Rail, Command][] = [];
        const commands = {
          publish: (rail: Rail, command: Command) => {
            waiting.push([rail, command]);
            return Promise.resolve();
          },
        };
        const work = createWorker({
          pool,
          logger,
          rails,
          registry,
          vault,
          pace,
          reviewAfterMs: 600 * 60_000,
        });
        for (let n = 0; n < 25; n++) {
          await round(commands);
          // Every command comes twice, and both at once.
          await Promise.all(
            waiting
              .splice(0)
              .flatMap(([rail, command]) => [work(rail, command), work(rail, command)]),
          );
          for (const [reference, { calls }] of truth) {
            const times = calls === "twice" ? 2 : calls === "once" ? 1 : 0;
            for (let k = 0; k < times; k++) {
              await hearFromRail(pool, logger, { rail: "mpesa-ke", reference }, real(reference));
            }
          }
          const now = Object.keys(await statuses())[0] ?? "";
          if (["confirmed", "manual_review"].includes(now)) break;
          await later(31);
        }
        const moved = [...truth.values()].filter((one) => one.moved).length;
        expect(moved).toBeLessThanOrEqual(1);
        expect(await statuses()).toEqual(moved === 1 ? { confirmed: 1 } : { manual_review: 1 });
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});

describe("the review queue", () => {
  const maker: Who = { id: "mary", roles: ["finance_maker"] };
  /** A payment that nobody could say anything about. */
  async function stuck() {
    await funded(1);
    mpesa.answer = unclear;
    patience.reviewAfterMs = 0;
    mpesa.say = unclear;
    const queue = await startCopy();
    await round(queue);
    await settles({ unknown: 1 });
    await round(queue);
    await settles({ manual_review: 1 });
    return { queue, id: await transferId() };
  }
  const propose = (id: string, outcome: string, more: object = {}, who = maker) => {
    const resolution = uuidV7();
    const body = {
      resolution_id: resolution,
      outcome,
      reason: "Seen in the portal",
      ...more,
    };
    return call(who, "POST", `/transfers/${id}/resolutions`, body).then((answer) => ({
      resolution,
      ...answer,
    }));
  };
  const approve = (resolution: string, who = approver) =>
    call(who, "POST", `/resolutions/${resolution}/approve`);

  it("shows who waits, with every attempt, to those who work there", async () => {
    const { id } = await stuck();
    const { body } = await call(maker, "GET", "/reviews");
    expect(body.transfers).toMatchObject([{ transfer_id: id, reason: "still_unknown" }]);
    const shown = await call(maker, "GET", `/transfers/${id}`);
    expect(shown.body).toMatchObject({
      status: "manual_review",
      attempts: [{ number: 1, status: "unknown", rail_id: null, asks: 1 }],
      resolutions: [],
    });
    const elsewhere: Who = { ...maker, countries: ["UG"] };
    expect((await call(elsewhere, "GET", "/reviews")).body.transfers).toEqual([]);
    expect((await call(elsewhere, "GET", `/transfers/${id}`)).body.code).toBe("out_of_scope");
    expect((await propose(id, "pay_again", {}, elsewhere)).body.code).toBe("out_of_scope");
  });

  it("it arrived: confirmed, once another person agrees", async () => {
    const { id, queue } = await stuck();
    const { resolution, status } = await propose(id, "paid", {
      rail_id: "SLK1",
    });
    expect([status, await statuses()]).toEqual([200, { manual_review: 1 }]);
    const both: Who = {
      id: "mary",
      roles: ["finance_maker", "finance_approver"],
    };
    expect((await approve(resolution, both)).body.code).toBe("proposer_cannot_approve");
    const admin: Who = { id: "root", roles: ["admin", "finance_approver"] };
    expect((await approve(resolution, admin)).body.code).toBe("admins_cannot_approve");
    for (let n = 0; n < 2; n++) expect((await approve(resolution)).body.decision).toBe("approved");
    expect(await onlyOne()).toMatchObject({
      status: "confirmed",
      attempt: "confirmed",
    });
    await round(queue);
    await sleep(200);
    expect(mpesa.orders).toHaveLength(1);
    const { rows } = await pool.query<{ action: string }>(
      `SELECT payload->'payload'->>'action' AS action FROM outbox
        WHERE payload->'payload'->>'action' LIKE 'payout_resolution.%' ORDER BY seq`,
    );
    expect(rows.map(({ action }) => action)).toEqual([
      "payout_resolution.proposed",
      "payout_resolution.approved",
    ]);
  });

  it("it did not arrive: paid again, by a new attempt", async () => {
    const { id, queue } = await stuck();
    await approve((await propose(id, "pay_again")).resolution);
    mpesa.answer = () => ({ state: "paid", railId: "P2" });
    await round(queue);
    await settles({ confirmed: 1 });
    const made = await attempts();
    expect(made.map(({ status }) => status)).toEqual(["failed", "confirmed"]);
    expect(made[0]?.failure_code).toBe("resolved_not_paid");
  });

  it("or given up, and that is the end", async () => {
    const { id, queue } = await stuck();
    await approve((await propose(id, "not_paid")).resolution);
    await later(600);
    for (let n = 0; n < 3; n++) await round(queue);
    await sleep(200);
    expect(await statuses()).toEqual({ failed: 1 });
    expect(mpesa.orders).toHaveLength(1);
    expect((await propose(id, "pay_again")).body.code).toBe("not_in_review");
  });

  it("the rail speaks up in between: then nobody is paid again", async () => {
    const { id } = await stuck();
    const { resolution } = await propose(id, "pay_again");
    const { reference } = await onlyOne();
    const news = { state: "paid", railId: "LATE" } as const;
    await hearFromRail(pool, logger, { rail: "mpesa-ke", reference }, news);
    expect((await approve(resolution)).body.code).toBe("already_paid");
    expect((await call(maker, "POST", `/resolutions/${resolution}/reject`)).status).toBe(200);
    expect((await propose(id, "not_paid")).body.code).toBe("already_paid");
    expect((await propose(id, "paid", { rail_id: "WRONG" })).body.code).toBe("other_rail_id");
    await approve((await propose(id, "paid", { rail_id: "LATE" })).resolution);
    expect(await statuses()).toEqual({ confirmed: 1 });
  });

  it("another beneficiary's payment is no proof", async () => {
    await funded(1);
    mpesa.answer = () => ({ state: "paid", railId: "THEIRS" });
    await round(await startCopy());
    await settles({ confirmed: 1 });
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM transfers");
    const theirs = rows[0]?.id;
    await funded(1);
    mpesa.answer = () => ({ state: "failed", code: "account_not_found" });
    await round(await startCopy());
    await settles({ confirmed: 1, manual_review: 1 });
    const mine = (await pool.query<{ id: string }>("SELECT id FROM transfers")).rows.find(
      ({ id }) => id !== theirs,
    );
    expect((await propose(mine?.id ?? "", "paid", { rail_id: "THEIRS" })).body.code).toBe(
      "rail_id_taken",
    );
  });

  it("one proposal at a time, and only from finance", async () => {
    const { id } = await stuck();
    const { status, resolution } = await propose(id, "pay_again");
    expect(status).toBe(200);
    expect((await propose(id, "not_paid")).body.code).toBe("resolution_waiting");
    const may = async (url: string) =>
      (
        await whoMayCall(
          auth,
          "payout-svc",
          async (headers) =>
            (await app.inject({ method: "POST", url, headers, payload: {} })).statusCode,
        )
      ).users.sort();
    expect(await may(`/transfers/${id}/resolutions`)).toEqual([
      "finance_approver",
      "finance_maker",
    ]);
    expect(await may(`/resolutions/${randomUUID()}/approve`)).toEqual(["finance_approver"]);
    expect((await call(maker, "POST", `/resolutions/${resolution}/reject`)).status).toBe(200);
    expect((await propose(id, "not_paid")).status).toBe(200);
  });

  it("the database refuses what the code would not do", async () => {
    const { id } = await stuck();
    for (const to of ["confirmed", "funds_reserved", "failed"]) {
      await expect(
        pool.query("UPDATE transfers SET status = $2 WHERE id = $1", [id, to]),
        to,
      ).rejects.toThrow("two people");
    }
    const { resolution } = await propose(id, "pay_again");
    await expect(
      pool.query(
        `UPDATE transfer_resolutions SET decision = 'approved', decided_by = proposed_by,
           decided_at = now() WHERE id = $1`,
        [resolution],
      ),
    ).rejects.toMatchObject({ constraint: "resolved_by_two" });
    // Approved, but the attempt that nobody knows about may still pay.
    await expect(
      withTransaction(pool, async (client) => {
        await client.query(
          `UPDATE transfer_resolutions SET decision = 'approved', decided_by = 'amos',
             decided_at = now() WHERE id = $1`,
          [resolution],
        );
        await client.query("UPDATE transfers SET status = 'funds_reserved' WHERE id = $1", [id]);
      }),
    ).rejects.toThrow("is not paid again");
  });
});
