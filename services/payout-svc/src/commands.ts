// Commands over RabbitMQ (ADR-0002): one queue for each rail, so that a slow
// one holds nobody else up; a delayed exchange for what has to be tried again
// later; and for each rail a dead-letter queue.
import { context } from "@opentelemetry/api";
import type { Rail } from "@uplifta/contracts";
import { contextFromAmqpHeaders, injectAmqpHeaders, type Logger } from "@uplifta/logger";
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export const EXCHANGE = "payout.commands";
export const DEAD = "payout.commands.dead";
export const queueOf = (rail: Rail) => `payout.${rail}`;
export const deadQueueOf = (rail: Rail) => `payout.${rail}.dead`;

const command = z.strictObject({
  attempt_id: z.uuid(),
  tries: z.number().int().min(0),
  ask: z.boolean().default(false),
});
export interface Command {
  attemptId: string;
  /** How often it was put off before. */
  tries: number;
  /** Do not pay: ask the rail what became of it. */
  ask?: boolean;
}
/** `again`: put off by so long. `dead`: nobody can do anything with it. */
export type Handled = "done" | "dead" | { again: number };

export interface CommandQueueOptions {
  url: string;
  logger: Logger;
  /** The rails, and how many commands of each to work on at once. */
  rails: ReadonlyMap<Rail, number>;
  /** Undefined: only publish. */
  handle?: (rail: Rail, command: Command) => Promise<Handled>;
}
export interface CommandQueue {
  /** Resolves once RabbitMQ has it safely. */
  publish(rail: Rail, command: Command, delayMs?: number): Promise<void>;
  ping(): Promise<void>;
  /** Takes no more commands, and waits for those in hand. */
  close(): Promise<void>;
}

export function startCommandQueue(options: CommandQueueOptions): CommandQueue {
  const { url, logger, rails, handle } = options;
  let connection: ChannelModel | undefined;
  let channel: ConfirmChannel | undefined;
  let closed = false;
  const working = new Set<Promise<void>>();
  const tags: string[] = [];
  const isClosed = () => closed;

  async function publish(
    rail: Rail,
    { attemptId, tries, ask = false }: Command,
    delayMs = 0,
  ): Promise<void> {
    const open = channel;
    if (open === undefined) throw new Error("RabbitMQ is not connected");
    await new Promise<void>((resolve, reject) => {
      open.publish(
        EXCHANGE,
        rail,
        Buffer.from(JSON.stringify({ attempt_id: attemptId, tries, ask })),
        {
          persistent: true,
          contentType: "application/json",
          headers: injectAmqpHeaders(delayMs > 0 ? { "x-delay": Math.round(delayMs) } : {}),
        },
        (error: unknown) => {
          if (error instanceof Error) reject(error);
          else if (error) reject(new Error("RabbitMQ refused a command"));
          else resolve();
        },
      );
    });
  }

  async function work(rail: Rail, message: ConsumeMessage, on: ConfirmChannel): Promise<void> {
    let read: Command | undefined;
    try {
      const { attempt_id, tries, ask } = command.parse(
        JSON.parse(message.content.toString("utf8")),
      );
      read = { attemptId: attempt_id, tries, ask };
    } catch {
      logger.error({ rail }, "a command that cannot be read");
    }
    try {
      const handled = read && handle ? await handle(rail, read) : "dead";
      if (handled === "dead") on.nack(message, false, false);
      else {
        // Put off first and then acknowledged: twice is harmless, never is not.
        if (handled !== "done" && read) {
          await publish(rail, { ...read, tries: read.tries + 1 }, handled.again);
        }
        on.ack(message);
      }
    } catch (error) {
      logger.error({ err: error, rail, attempt_id: read?.attemptId }, "a command must wait");
      // Not at once again, or a fault would keep us busy. If the connection
      // is gone, RabbitMQ gives it to somebody else by itself.
      await sleep(1000);
      try {
        on.nack(message, false, true);
      } catch {
        // See above.
      }
    }
  }

  /** Connects and starts to work. What it returns resolves when the connection is gone. */
  async function open(): Promise<{ gone: Promise<void> }> {
    const made = await connect(url);
    // From the first moment: it can be gone again before we have finished here.
    const gone = new Promise<void>((resolve) => {
      made.once("close", resolve);
    });
    // Without a listener an error would end the process; `close` follows it.
    made.on("error", (error: unknown) => {
      logger.warn({ err: error }, "RabbitMQ connection failed");
    });
    try {
      const on = await made.createConfirmChannel();
      on.on("error", (error: unknown) => {
        logger.warn({ err: error }, "RabbitMQ channel failed");
        void made.close().catch(() => undefined);
      });
      await on.assertExchange(EXCHANGE, "x-delayed-message", {
        durable: true,
        arguments: { "x-delayed-type": "direct" },
      });
      await on.assertExchange(DEAD, "direct", { durable: true });
      for (const rail of rails.keys()) {
        await on.assertQueue(deadQueueOf(rail), { durable: true });
        await on.bindQueue(deadQueueOf(rail), DEAD, rail);
        await on.assertQueue(queueOf(rail), {
          durable: true,
          deadLetterExchange: DEAD,
          deadLetterRoutingKey: rail,
        });
        await on.bindQueue(queueOf(rail), EXCHANGE, rail);
      }
      connection = made;
      channel = on;
      tags.length = 0;
      if (handle === undefined) return { gone };
      for (const [rail, atOnce] of rails) {
        // For each consumer on its own.
        await on.prefetch(atOnce);
        const { consumerTag } = await on.consume(queueOf(rail), (message) => {
          if (message === null) return;
          const run = context
            .with(contextFromAmqpHeaders(message.properties.headers), () => work(rail, message, on))
            .finally(() => working.delete(run));
          working.add(run);
        });
        tags.push(consumerTag);
      }
      return { gone };
    } catch (error) {
      connection = channel = undefined;
      await made.close().catch(() => undefined);
      throw error;
    }
  }

  /** Takes no more, waits for what is in hand, and hangs up. */
  async function finish(): Promise<void> {
    const on = channel;
    if (on !== undefined) {
      for (const tag of tags) await on.cancel(tag).catch(() => undefined);
    }
    while (working.size > 0) await Promise.allSettled([...working]);
    await connection?.close().catch(() => undefined);
  }

  const stopping = new AbortController();
  const running = (async () => {
    for (let failures = 0; !isClosed();) {
      try {
        const { gone } = await open();
        failures = 0;
        // Told to stop while we were connecting: nobody else closes this one.
        if (isClosed()) await finish();
        await gone;
        connection = channel = undefined;
        if (!isClosed()) logger.warn("RabbitMQ is gone; connecting again");
      } catch (error) {
        failures++;
        logger.warn({ err: error, failures }, "cannot reach RabbitMQ; will retry");
      }
      if (isClosed()) return;
      await sleep(Math.min(10_000, 200 * 2 ** failures), undefined, {
        signal: stopping.signal,
      }).catch(() => undefined);
    }
  })();

  return {
    publish,
    ping: () =>
      channel === undefined
        ? Promise.reject(new Error("RabbitMQ is not connected"))
        : Promise.resolve(),
    async close() {
      closed = true;
      stopping.abort();
      await finish();
      await running;
    },
  };
}
