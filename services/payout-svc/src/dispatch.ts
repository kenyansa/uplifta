// Sending the money: funded batches become attempts, attempts become commands
// for each rail's queue, and a worker takes each command to its rail once.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RAILS, uuidV7, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import {
  RailUnclear,
  type Destination,
  type Failed,
  type NotSent,
  type Paid,
  type PayoutRail,
  type Pending,
} from "@uplifta/rails";
import { PRODUCER, lockBatch, move, type Actor } from "./batches.ts";
import type { Command, CommandQueue, Handled } from "./commands.ts";
import { Refusal } from "./http.ts";
import type { Pace } from "./pace.ts";
import type { Registry, Vault } from "./peers.ts";
import { STOPPED } from "./stops.ts";
import {
  failAttempt,
  hearFromRail,
  lockAttempt,
  moveTransfer,
  setUnknown,
  toReview,
  transfersById,
  attemptById,
  moveTransfers,
  type Transfer,
} from "./transfers.ts";

const SELF: Actor = { type: "service", id: PRODUCER };

export interface DispatchDependencies {
  pool: Pool;
  logger: Logger;
  commands: Pick<CommandQueue, "publish">;
  /** How many commands may wait for one rail. The rest wait in our database. */
  window?: number;
  /** When a payment without a callback is asked about, in seconds. */
  callbackWithinS: (rail: Rail) => number | null;
}

const ALL_RAILS = Object.keys(RAILS) as Rail[];
const WINDOW = 300;
const CLAIM_AT_ONCE = 50;

/** One look at what can be sent. Failures are logged; the next round tries again. */
export async function dispatchRound(dependencies: DispatchDependencies): Promise<void> {
  const { pool, logger } = dependencies;
  await startBatches(pool);
  await tidyUp(dependencies);
  await Promise.all(
    ALL_RAILS.map(async (rail) => {
      try {
        await askAbout(dependencies, rail);
        await fillQueue(dependencies, rail);
      } catch (error) {
        logger.warn({ err: error, rail }, "could not queue payments; will retry");
      }
    }),
  );
}

async function startBatches(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM payout_batches WHERE status = 'funded' ORDER BY created_at",
  );
  for (const { id } of rows) {
    await withTransaction(pool, async (client) => {
      const batch = await lockBatch(client, id);
      if (batch.status === "funded") await move(client, batch, "dispatching", SELF);
    });
  }
}

/** After a crash, or a command that RabbitMQ lost. */
async function tidyUp({ pool, logger }: DispatchDependencies): Promise<void> {
  await pool.query(
    `UPDATE transfer_attempts SET published_at = NULL
      WHERE status = 'queued' AND greatest(published_at, due_at) < now() - interval '10 minutes'`,
  );
  // Whoever sent these never wrote down what came of it: nobody knows.
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM transfer_attempts
      WHERE status = 'submitted' AND submitted_at < now() - interval '2 minutes' LIMIT 500`,
  );
  for (const { id } of rows) {
    logger.warn({ attempt_id: id }, "a payment was sent, and then we stopped: unknown");
    await makeUnknown(pool, id);
  }
}

const makeUnknown = (pool: Pool, id: string): Promise<void> =>
  withTransaction(pool, async (client) => {
    const locked = await lockAttempt(client, { id });
    if (locked !== undefined) await setUnknown(client, locked);
  });

/** A rail that calls nobody back is asked after this. */
const ASK_AFTER_S = 10;
/** Each round, so twice a second: about as fast as a rail may be asked. */
const ASK_AT_ONCE = 25;

/**
 * The timeout sweeper (§8.3). Payments whose callback is overdue become
 * `unknown`, and for each that is due a command goes out to ask the rail.
 * Kill switches do not stop this: nothing stays half sent.
 */
async function askAbout(
  { pool, commands, callbackWithinS }: DispatchDependencies,
  rail: Rail,
): Promise<void> {
  const overdue = await pool.query<{ id: string }>(
    `SELECT id FROM transfer_attempts
      WHERE status = 'accepted_by_rail' AND rail = $1
        AND submitted_at < now() - $2 * interval '1 second'
      ORDER BY submitted_at LIMIT 100`,
    [rail, callbackWithinS(rail) ?? ASK_AFTER_S],
  );
  for (const { id } of overdue.rows) await makeUnknown(pool, id);

  // The worker says when to ask again. Should the command be lost, we come
  // back to it after ten minutes.
  const due = await pool.query<{ id: string }>(
    `UPDATE transfer_attempts SET ask_at = now() + interval '10 minutes'
      WHERE id IN (SELECT id FROM transfer_attempts
                    WHERE rail = $1 AND ask_at <= now() ORDER BY ask_at LIMIT $2
                      FOR UPDATE SKIP LOCKED)
      RETURNING id`,
    [rail, ASK_AT_ONCE],
  );
  const ids = due.rows.map(({ id }) => id);
  const sent = await Promise.allSettled(
    ids.map((attemptId) => commands.publish(rail, { attemptId, ask: true })),
  );
  const failed = ids.filter((_, n) => sent[n]?.status === "rejected");
  if (failed.length === 0) return;
  await pool.query(
    "UPDATE transfer_attempts SET ask_at = now() WHERE id = ANY ($1::uuid[]) AND ask_at IS NOT NULL",
    [failed],
  );
  throw new Error(`RabbitMQ did not take ${String(failed.length)} questions`);
}

async function fillQueue(
  { pool, commands, window = WINDOW }: DispatchDependencies,
  rail: Rail,
): Promise<void> {
  // Those put off count too: while the registry is down, say, we would claim
  // the whole batch otherwise.
  const { rows } = await pool.query<{ waiting: number }>(
    `SELECT count(*)::integer AS waiting FROM transfer_attempts
      WHERE rail = $1 AND status = 'queued' AND (published_at IS NOT NULL OR due_at > now())`,
    [rail],
  );
  let room = window - (rows[0]?.waiting ?? 0);
  // First those put off until now, parked by a stop, or kept from RabbitMQ by a crash.
  const unsent = await pool.query<{ id: string }>(
    `SELECT a.id FROM transfer_attempts a JOIN transfers t ON t.id = a.transfer_id
       JOIN payout_batches b ON b.id = t.batch_id
      WHERE a.rail = $1 AND a.status = 'queued' AND a.published_at IS NULL
        AND a.due_at <= now() AND NOT ${STOPPED}
      ORDER BY a.due_at, a.id LIMIT $2`,
    [rail, Math.max(room, 0)],
  );
  await publishAll(
    pool,
    commands,
    rail,
    unsent.rows.map(({ id }) => id),
  );
  room -= unsent.rows.length;
  while (room > 0) {
    const made = await claim(pool, rail, Math.min(room, CLAIM_AT_ONCE));
    if (made.length === 0) return;
    await publishAll(pool, commands, rail, made);
    room -= made.length;
  }
}

/** Takes transfers that nobody else is taking, and saves an attempt for each. */
const claim = (pool: Pool, rail: Rail, limit: number): Promise<string[]> =>
  withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT t.id FROM transfers t JOIN payout_batches b ON b.id = t.batch_id
        WHERE t.status = 'pending' AND t.rail = $1 AND b.status = 'dispatching' AND NOT ${STOPPED}
        ORDER BY t.id LIMIT $2 FOR UPDATE OF t SKIP LOCKED`,
      [rail, limit],
    );
    const made: string[] = rows.map(() => uuidV7());
    if (made.length === 0) return made;
    await client.query(
      `INSERT INTO transfer_attempts (id, transfer_id, number, rail, reference)
       SELECT id, transfer_id, 1, $1, reference
         FROM unnest($2::uuid[], $3::uuid[], $4::uuid[]) AS made (id, transfer_id, reference)`,
      [rail, made, rows.map(({ id }) => id), rows.map(() => randomUUID())],
    );
    // The ledger reserved the whole batch when it was funded.
    const claimed = await transfersById(
      client,
      rows.map(({ id }) => id),
    );
    await moveTransfers(client, claimed, ["funds_reserved"]);
    return made;
  });

/**
 * Marked first and published after it: a worker that parks one must not have
 * its mark overwritten. If we stop in between, `tidyUp` sends them again, and
 * a command that comes twice does nothing.
 */
async function publishAll(
  pool: Pool,
  commands: Pick<CommandQueue, "publish">,
  rail: Rail,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await pool.query(
    `UPDATE transfer_attempts SET published_at = now(), due_at = now()
      WHERE id = ANY ($1::uuid[]) AND status = 'queued'`,
    [ids],
  );
  const sent = await Promise.allSettled(
    ids.map((attemptId) => commands.publish(rail, { attemptId })),
  );
  const failed = ids.filter((_, n) => sent[n]?.status === "rejected");
  if (failed.length === 0) return;
  await pool.query(
    `UPDATE transfer_attempts SET published_at = NULL
      WHERE id = ANY ($1::uuid[]) AND status = 'queued'`,
    [failed],
  );
  throw new Error(`RabbitMQ did not take ${String(failed.length)} commands`);
}

export interface WorkerDependencies {
  pool: Pool;
  logger: Logger;
  rails: ReadonlyMap<Rail, PayoutRail>;
  registry: Pick<Registry, "payee">;
  vault: Vault;
  pace: Pick<Pace, "next">;
  /** How long to ask about a payment before a person has to look. */
  reviewAfterMs: number;
}

/** Enough for a service that is down for a few hours. */
export const MAX_TRIES = 50;
/** From 2 seconds to 5 minutes, spread out, so that not all come back at once. */
export const backoffMs = (tries: number, random = Math.random()) =>
  Math.min(300_000, 2000 * 2 ** Math.min(tries, 10)) * (0.5 + random / 2);

/** From half a minute to a quarter of an hour. */
export const askAgainMs = (tries: number, random = Math.random()) =>
  Math.min(900_000, 30_000 * 2 ** Math.min(tries, 10)) * (0.5 + random / 2);

/** Lets only so many do something at once; the others wait their turn. */
function slots(count: number) {
  let free = count;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free++;
      else next();
    }
  };
}

/** How many commands of a rail to have in hand: some are made ready while others are with it. */
export const inHand = (rail: PayoutRail): number => 3 * rail.limits().concurrent;

/** Takes one command to its rail. Until `submit` nothing has left, so it can be put off. */
export function createWorker(dependencies: WorkerDependencies) {
  const { pool, logger, rails, registry, vault, pace, reviewAfterMs } = dependencies;

  const places = new Map<Rail, ReturnType<typeof slots>>();
  const placeAt = (rail: Rail, to: PayoutRail) => {
    const place = places.get(rail) ?? slots(to.limits().concurrent);
    places.set(rail, place);
    return place;
  };

  /** The dispatcher sends a new command when it is due (ADR-0017). */
  const putOff = async (attemptId: string, tries: number): Promise<Handled> => {
    await pool.query(
      `UPDATE transfer_attempts SET published_at = NULL, tries = tries + 1,
              due_at = now() + $2 * interval '1 millisecond'
        WHERE id = $1 AND status = 'queued'`,
      [attemptId, backoffMs(tries)],
    );
    return "done";
  };

  /** It never left, and will not by itself: a person decides. */
  const giveUp = async (attemptId: string, code: string): Promise<Handled> => {
    await withTransaction(pool, async (client) => {
      const locked = await lockAttempt(client, { id: attemptId });
      if (locked?.attempt.status !== "queued") return;
      await failAttempt(client, locked, code);
    });
    return "dead";
  };

  /** Where the money goes; undefined if they are not to be paid there any more. */
  async function destination(transfer: Transfer): Promise<Destination | undefined> {
    const payee = await registry.payee(transfer.cycleId, transfer.beneficiaryId);
    if (
      payee?.instrumentId !== transfer.instrumentId ||
      payee.numberToken !== transfer.numberToken ||
      payee.rail !== transfer.rail
    ) {
      return undefined;
    }
    const value = await vault.open(transfer.numberToken, `payout transfer ${transfer.id}`);
    return transfer.bankCode === null
      ? { phone: value }
      : { account: value, bankCode: transfer.bankCode };
  }

  /**
   * The one way to `submitted`, in one transaction with the look at the kill
   * switches. Only who gets `true` may send, so an attempt is sent once.
   */
  const take = (attemptId: string, account: string): Promise<boolean> =>
    withTransaction(pool, async (client) => {
      const locked = await lockAttempt(client, { id: attemptId });
      if (locked?.attempt.status !== "queued") return false;
      const { rows } = await client.query<{ stopped: boolean }>(
        `SELECT ${STOPPED} AS stopped FROM transfers t
           JOIN payout_batches b ON b.id = t.batch_id WHERE t.id = $1`,
        [locked.transfer.id],
      );
      if (rows[0]?.stopped !== false) {
        // Parked: the dispatcher sends a new command once the stop is lifted.
        await client.query("UPDATE transfer_attempts SET published_at = NULL WHERE id = $1", [
          attemptId,
        ]);
        return false;
      }
      await client.query(
        `UPDATE transfer_attempts SET status = 'submitted', submitted_at = now(), account = $2
          WHERE id = $1`,
        [attemptId, account],
      );
      await moveTransfers(client, [locked.transfer], ["risk_cleared", "submitted"]);
      return true;
    });

  const backToQueue = (attemptId: string): Promise<void> =>
    withTransaction(pool, async (client) => {
      const locked = await lockAttempt(client, { id: attemptId });
      if (locked?.attempt.status !== "submitted") return;
      await client.query(
        "UPDATE transfer_attempts SET status = 'queued', submitted_at = NULL WHERE id = $1",
        [attemptId],
      );
      await moveTransfer(client, locked.transfer, "funds_reserved", "not_sent");
    });

  /** Asks the rail what became of a payment. Never sends one. */
  async function ask(rail: Rail, attemptId: string): Promise<Handled> {
    const about = { rail, attempt_id: attemptId };
    const found = await attemptById(pool, attemptId);
    const to = rails.get(rail);
    if (found?.attempt.rail !== rail || to === undefined) {
      logger.error(about, "a question about a payment we do not know");
      return "dead";
    }
    const { submittedAt, askAt, askTries: tries, reference, account } = found.attempt;
    // Settled since.
    if (askAt === null || submittedAt === null) return "done";
    try {
      // It would say that it never heard of it, and we would pay again.
      if (account !== to.account) throw new RailUnclear("sent from another account than ours now");
      const answer = await placeAt(
        rail,
        to,
      )(async () => {
        await sleep(await pace.next(rail, to.limits().perSecond));
        await pool.query("UPDATE transfer_attempts SET asks = asks + 1 WHERE id = $1", [attemptId]);
        return to.queryStatus({ reference, sentAt: submittedAt });
      });
      if (answer.state === "paid" || answer.state === "failed") {
        await hearFromRail(pool, logger, { rail, reference }, answer);
        return "done";
      }
    } catch (error) {
      logger.warn({ ...about, err: error, tries }, "a rail could not say what became of a payment");
    }
    if (Date.now() - submittedAt.getTime() >= reviewAfterMs) {
      await withTransaction(pool, async (client) => {
        const locked = await lockAttempt(client, { id: attemptId });
        if (locked === undefined || locked.attempt.askAt === null) return;
        logger.error(about, "nobody could say what became of a payment");
        const { status } = locked.attempt;
        const why = status === "failed" ? "failure_not_confirmed" : "still_unknown";
        await toReview(client, logger, locked.transfer, why);
      });
      return "done";
    }
    await pool.query(
      `UPDATE transfer_attempts SET ask_tries = ask_tries + 1,
              ask_at = now() + $2 * interval '1 millisecond'
        WHERE id = $1 AND ask_at IS NOT NULL`,
      [attemptId, askAgainMs(tries)],
    );
    return "done";
  }

  return async function handle(
    rail: Rail,
    { attemptId, ask: asking = false }: Command,
  ): Promise<Handled> {
    if (asking) return ask(rail, attemptId);
    const about = { rail, attempt_id: attemptId };
    const found = await attemptById(pool, attemptId);
    const to = rails.get(rail);
    if (found?.attempt.rail !== rail || to === undefined) {
      logger.error(about, "a command for a payment we do not know");
      return "dead";
    }
    const { transfer, attempt } = found;
    if (attempt.status !== "queued") return "done";
    const { reference, tries } = attempt;

    const cannot = (error: unknown): Promise<Handled> => {
      if (error instanceof Refusal) {
        logger.error({ ...about, err: error }, "a payment cannot be sent");
        return giveUp(attemptId, "number_not_readable");
      }
      if (tries >= MAX_TRIES) {
        logger.error({ ...about, err: error }, "gave a payment up after many tries");
        return giveUp(attemptId, "gave_up");
      }
      logger.warn({ ...about, err: error, tries }, "a payment must wait");
      return putOff(attemptId, tries);
    };

    let payTo: Destination | undefined;
    try {
      payTo = await destination(transfer);
    } catch (error) {
      return cannot(error);
    }
    if (payTo === undefined) {
      // On hold since, withdrawn, or with another number: not what was approved.
      await withTransaction(pool, async (client) => {
        const locked = await lockAttempt(client, { id: attemptId });
        if (locked?.attempt.status === "queued") {
          await failAttempt(client, locked, "payee_changed");
        }
      });
      return "done";
    }

    const order = { reference, amount: transfer.amount, to: payTo };
    return placeAt(
      rail,
      to,
    )(async (): Promise<() => Promise<Handled>> => {
      try {
        await sleep(await pace.next(rail, to.limits().perSecond));
      } catch (error) {
        return () => cannot(error);
      }
      if (!(await take(attemptId, to.account))) return () => Promise.resolve("done");
      let answer: Paid | Failed | Pending | NotSent;
      try {
        answer = await to.submit(order);
      } catch (error) {
        // Whatever it was, the rail may have it (§8.3).
        const log = { ...about, err: error };
        if (error instanceof RailUnclear) logger.warn(log, "a payment's outcome is unknown");
        else logger.error(log, "an adapter broke: the payment's outcome is unknown");
        return async () => {
          await makeUnknown(pool, attemptId);
          return "done";
        };
      }
      if (answer.state === "not_sent") {
        logger.warn({ ...about, tries }, "a rail did not take a payment; will retry");
        return async () => {
          await backToQueue(attemptId);
          return tries >= MAX_TRIES ? giveUp(attemptId, "gave_up") : putOff(attemptId, tries);
        };
      }
      const news = answer;
      return async () => {
        await hearFromRail(pool, logger, { rail, reference }, news);
        return "done";
      };
      // The rest is ours: the place is free for the next one.
    }).then((finish) => finish());
  };
}
