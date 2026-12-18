// The inside of every simulated provider: it takes payments, decides how they
// end and calls back. What its API looks like is in providers/.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { PAYOUT_CURRENCY, RAILS, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { money, type Money } from "@uplifta/money";
import { HttpProblem } from "@uplifta/service";
import { settingsOf, type Settings } from "./settings.ts";

export interface Payment {
  rail: Rail;
  reference: string;
  receipt: string;
  amount: Money;
  accountName: string;
  acceptedAt: Date;
  settlesAt: Date;
  /** Null while the rail is working on it. */
  ended: "paid" | "insufficient_float" | "account_not_found" | null;
}

export interface Callback {
  rail: Rail;
  reference: string;
  about: "result" | "progress" | "status";
  url: string;
}
/** What to send: made when it is sent, by the provider's own part. */
export type Compose = (
  callback: Callback,
  payment: Payment | undefined,
) => { method: "POST" | "PUT"; body: object };

export interface NewPayment {
  rail: Rail;
  reference: string;
  amount: Money;
  /** The phone or account number, for the name behind it. It is not kept. */
  number: string;
  /** Undefined: this rail sends none. */
  callbackUrl?: string | undefined;
  /** The rail pays while the caller waits. */
  atOnce?: boolean;
  /** The rail also calls back to say that it is still working on it. */
  reportsProgress?: boolean;
}
export type Taken =
  | { taken: "new" | "duplicate"; payment: Payment; answer: "given" | "lost" }
  | { taken: "never"; answer: "lost" };

const FIRST = ["Amina", "Baraka", "Chimwemwe", "Daudi", "Esther", "Farida", "Grace", "Hassan"];
const LAST = ["Banda", "Kato", "Moyo", "Mwangi", "Njoroge", "Phiri", "Seretse", "Wanjiru"];

/** A made-up name, the same every time for a number, and another one for `somebodyElse`. */
export function nameBehind(number: string, somebodyElse = false): string {
  const hash = createHash("sha256").update(number).digest();
  const pick = (list: readonly string[], n: number) => list[n % list.length] ?? "";
  return `${pick(FIRST, (hash[0] ?? 0) + (somebodyElse ? 1 : 0))} ${pick(LAST, hash[1] ?? 0)}`;
}

/** A phone number as every provider writes it: without 0 or its country's code. */
const local = (number: string) =>
  /[A-Z]/.test(number)
    ? number
    : number
        .replace(/\D/g, "")
        .replace(/^(?:254|255|256|265|267)(?=\d{8,9}$)/, "")
        .replace(/^0/, "");
/** What a number is kept as, where somebody was given one: never the number itself. */
export const numberHash = (number: string): string =>
  createHash("sha256")
    .update(`number:${local(number)}`)
    .digest("hex");

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789";
const newReceipt = () =>
  Array.from(randomBytes(12), (byte) => LETTERS.charAt(byte % LETTERS.length)).join("");

const PAYMENT = `rail, reference, receipt, amount_minor AS "amountMinor", currency,
  account_name AS "accountName", accepted_at AS "acceptedAt", settles_at AS "settlesAt",
  CASE WHEN settles_at <= clock_timestamp() THEN outcome END AS ended`;
type Row = Omit<Payment, "amount"> & { amountMinor: bigint; currency: Money["currency"] };
const fromRow = ({ amountMinor, currency, ...rest }: Row): Payment => ({
  ...rest,
  amount: money(amountMinor, currency),
});

const CALLBACK_TIMEOUT_MS = 5000;
/** How long after a callback its copy, or a late "still working on it", follows. */
const SOON_MS = 100;

export interface SimulatorOptions {
  pool: Pool;
  logger: Logger;
  compose: Compose;
  /** The only place callbacks go to, as an origin: `http://127.0.0.1:4004`. */
  callbackOrigin: string;
  /** Whether something happens that does in this many cases out of a hundred. */
  happens?: (percent: number) => boolean;
}

export function createSimulator(options: SimulatorOptions) {
  const { pool, logger, compose, callbackOrigin } = options;
  const happens = options.happens ?? ((percent: number) => randomInt(100) < percent);

  async function find(db: Queryable, rail: Rail, reference: string): Promise<Payment | undefined> {
    const { rows } = await db.query<Row>(
      `SELECT ${PAYMENT} FROM payments WHERE rail = $1 AND reference = $2`,
      [rail, reference],
    );
    return rows[0] && fromRow(rows[0]);
  }

  /** Whose number it is: one of the made-up people (people.ts), or a made-up name. */
  async function nameOf(number: string, somebodyElse = false): Promise<string> {
    if (!somebodyElse) {
      const { rows } = await pool.query<{ name: string }>(
        "SELECT name FROM account_names WHERE number_hash = $1",
        [numberHash(number)],
      );
      if (rows[0] !== undefined) return rows[0].name;
    }
    return nameBehind(number, somebodyElse);
  }

  async function send(callback: Callback): Promise<void> {
    const { rail, reference, about, url } = callback;
    try {
      const { method, body } = compose(callback, await find(pool, rail, reference));
      const response = await fetch(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
      });
      await response.body?.cancel();
      logger.info({ rail, reference, about, status: response.status }, "called back");
    } catch (error) {
      // Like a real provider, it does not try again.
      logger.warn({ err: error, rail, reference, about }, "could not call back");
    }
  }

  async function plan(
    db: Queryable,
    { rail, reference, about, url }: Callback,
    afterMs: number,
  ): Promise<void> {
    await db.query(
      `INSERT INTO callbacks (rail, reference, about, url, due_at)
       VALUES ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')`,
      [rail, reference, about, url, afterMs],
    );
  }

  function checkCallback(url: string): void {
    if (!URL.canParse(url) || new URL(url).origin !== callbackOrigin) {
      throw new HttpProblem(400, "invalid_callback_host");
    }
  }

  const outcome = (settings: Settings) =>
    happens(settings.unknown_accounts)
      ? "account_not_found"
      : happens(settings.insufficient_float)
        ? "insufficient_float"
        : "paid";

  return {
    happens,
    settings: (rail: Rail) => settingsOf(pool, rail),
    find: (rail: Rail, reference: string) => find(pool, rail, reference),

    nameOf,
    /** Takes a payment, unless it has one with that reference. */
    async pay(order: NewPayment): Promise<Taken> {
      const { rail, reference, amount, number, callbackUrl: url, atOnce, reportsProgress } = order;
      if (amount.currency !== PAYOUT_CURRENCY[RAILS[rail].country] || amount.amount <= 0n) {
        throw new HttpProblem(400, "invalid_amount");
      }
      if (url !== undefined) checkCallback(url);
      const settings = await settingsOf(pool, rail);
      if (happens(settings.lost_requests)) return { taken: "never", answer: "lost" };

      const early = url !== undefined && happens(settings.early_callbacks);
      const settleMs = early || atOnce === true ? 0 : settings.settle_ms;
      const name = await nameOf(number, happens(settings.wrong_names));
      const taken = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<Row>(
          `INSERT INTO payments (rail, reference, receipt, amount_minor, currency, account_name,
             outcome, settles_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8 * interval '1 millisecond')
           ON CONFLICT (rail, reference) DO NOTHING
           RETURNING ${PAYMENT}`,
          [
            rail,
            reference,
            newReceipt(),
            amount.amount,
            amount.currency,
            name,
            outcome(settings),
            settleMs,
          ],
        );
        if (rows[0] === undefined) return undefined;
        if (url !== undefined && !happens(settings.lost_callbacks)) {
          const result: Callback = { rail, reference, about: "result", url };
          if (!early) await plan(client, result, settleMs);
          if (happens(settings.duplicate_callbacks)) {
            await plan(client, result, settleMs + SOON_MS);
          }
          if (early && reportsProgress === true) {
            await plan(client, { ...result, about: "progress" }, SOON_MS);
          }
          return { payment: fromRow(rows[0]), tellNow: early ? result : undefined };
        }
        return { payment: fromRow(rows[0]), tellNow: undefined };
      });
      if (taken === undefined) {
        const payment = await find(pool, rail, reference);
        if (payment === undefined) throw new Error("a payment disappeared");
        return { taken: "duplicate", payment, answer: "given" };
      }
      if (taken.tellNow !== undefined) await send(taken.tellNow);
      return {
        taken: "new",
        payment: taken.payment,
        answer: happens(settings.lost_answers) ? "lost" : "given",
      };
    },

    /** Answers a question about a payment by callback, as Daraja does. */
    async answerLater(rail: Rail, reference: string, url: string): Promise<void> {
      checkCallback(url);
      const { latency_ms: latencyMs } = await settingsOf(pool, rail);
      await plan(pool, { rail, reference, about: "status", url }, latencyMs);
    },

    /** Sends the callbacks that are due. Each is sent once, whoever else is sending. */
    async callBack(): Promise<void> {
      for (;;) {
        const { rows } = await pool.query<Callback>(
          `UPDATE callbacks SET sent_at = now() WHERE id IN (
             SELECT id FROM callbacks WHERE sent_at IS NULL AND due_at <= now()
             ORDER BY due_at LIMIT 50 FOR UPDATE SKIP LOCKED)
           RETURNING rail, reference, about, url`,
        );
        if (rows.length === 0) return;
        await Promise.all(rows.map(send));
      }
    },

    /** What a rail paid from `from` until just before `to`. */
    async paidBetween(rail: Rail, from: Date, to: Date): Promise<Payment[]> {
      const { rows } = await pool.query<Row>(
        `SELECT ${PAYMENT} FROM payments
         WHERE rail = $1 AND outcome = 'paid' AND settles_at >= $2 AND settles_at < $3
           AND settles_at <= now()
         ORDER BY settles_at, receipt`,
        [rail, from, to],
      );
      return rows.map(fromRow);
    },
  };
}
export type Simulator = ReturnType<typeof createSimulator>;
