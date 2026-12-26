import { setTimeout as sleep } from "node:timers/promises";
import {
  Consumer,
  ProduceAcks,
  Producer,
  stringDeserializers,
  stringSerializers,
  type ConnectionOptions,
} from "@platformatic/kafka";
import { SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api";
import type { EventDefinition, EventRegistry } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { contextFromKafkaHeaders, scrubText } from "@uplifta/logger";
import {
  PoisonMessageError,
  processOnce,
  type Handler,
  type IncomingMessage,
  type Ordering,
  type ProcessResult,
} from "./process.ts";

export interface ConsumerLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface ConsumerResult {
  status: ProcessResult | "dead_lettered";
  /** From the message header; absent for a message without one. */
  eventId: string | undefined;
  topic: string;
  partition: number;
  offset: bigint;
  attempts: number;
}

export interface KafkaConsumerOptions<D extends EventDefinition> {
  /** The consumer's name: its Kafka group id and its inbox history. */
  consumer: string;
  brokers: string[];
  /** How to sign in (ADR-0016). Undefined: the broker asks nobody. */
  sasl?: ConnectionOptions["sasl"];
  tls?: ConnectionOptions["tls"];
  topics: string[];
  pool: Pool;
  registry: EventRegistry<D>;
  handler: Handler<D>;
  ordering?: Ordering;
  /**
   * Handler failures are retried this many times in all (default 5), then
   * dead-lettered. Infinity: never give up, for a consumer that must not
   * lose an event; the ones behind it wait.
   */
  retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  /**
   * How long the group waits for a silent member before giving its
   * partitions to another. A crashed consumer's messages resume after this.
   * Default 30 s; the broker's minimum is usually 6 s.
   */
  sessionTimeoutMs?: number;
  /** Default `dlq.<consumer>`. Must exist. */
  deadLetterTopic?: string;
  logger?: ConsumerLogger;
  /** Called after each message is settled and its offset committed. */
  onResult?: (result: ConsumerResult) => void;
  /**
   * Called if consuming ends on an error, which leaves the service up but
   * deaf. Throw here to bring the process down, so that it is restarted.
   */
  onCrash?: (error: unknown) => void;
  /** Fault injection for tests: after the handler's commit, before the offset commit. */
  faults?: { afterProcess?: () => void | Promise<void> };
}

export interface KafkaConsumer {
  /** Joins the group and starts consuming. Resolves once consuming has begun. */
  start(): Promise<void>;
  /** Finishes the message in hand, commits it, and leaves the group. */
  stop(): Promise<void>;
}

/**
 * A Kafka consumer that processes each event once per consumer (ADR-0004,
 * spec 18). For each message, in order:
 * 1. continue the producer's trace from the headers;
 * 2. processOnce: inbox record and handler in one transaction;
 * 3. on a handler error, retry with backoff; after the last attempt, or at
 *    once for a message that can never be processed, send it to the
 *    dead-letter topic with the reason in its headers;
 * 4. only then commit the offset. A crash before the commit redelivers the
 *    message, and the inbox turns it into a no-op.
 *
 * Messages are handled one at a time, so a slow message holds up the rest.
 */
export function createKafkaConsumer<D extends EventDefinition>(
  options: KafkaConsumerOptions<D>,
): KafkaConsumer {
  const attempts = options.retry?.attempts ?? 5;
  const baseDelayMs = options.retry?.baseDelayMs ?? 200;
  const maxDelayMs = options.retry?.maxDelayMs ?? 30_000;
  const deadLetterTopic = options.deadLetterTopic ?? `dlq.${options.consumer}`;
  const sessionTimeout = options.sessionTimeoutMs ?? 30_000;
  const { logger } = options;

  const connection = {
    bootstrapBrokers: options.brokers,
    ...(options.sasl === undefined ? {} : { sasl: options.sasl }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  };
  const kafka = new Consumer({
    clientId: options.consumer,
    groupId: options.consumer,
    ...connection,
    deserializers: stringDeserializers,
  });
  const deadLetters = new Producer({
    clientId: `${options.consumer}-dlq`,
    ...connection,
    serializers: stringSerializers,
    idempotent: true,
    acks: ProduceAcks.ALL,
    autocreateTopics: false,
  });

  let stream: Awaited<ReturnType<typeof kafka.consume>> | undefined;
  let loop: Promise<void> | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let stopping = false;
  const stopSignal = new AbortController();
  // A function, because it can change during any await.
  const isStopping = () => stopping;

  async function deadLetter(
    incoming: IncomingMessage,
    key: string | undefined,
    reason: "invalid_message" | "handler_failed",
    error: unknown,
    tries: number,
  ): Promise<void> {
    const headers = {
      ...incoming.headers,
      dlq_consumer: options.consumer,
      dlq_reason: reason,
      // Handler errors can quote data; scrub PII before it leaves the service.
      dlq_error: scrubText(error instanceof Error ? error.message : String(error)).slice(0, 500),
      dlq_attempts: String(tries),
      dlq_topic: incoming.topic,
      dlq_partition: String(incoming.partition),
      dlq_offset: String(incoming.offset),
    };
    // Until the dead letter is acknowledged, the offset must not be committed.
    for (let n = 1; ; n++) {
      try {
        await deadLetters.send({
          messages: [
            {
              topic: deadLetterTopic,
              ...(key === undefined ? {} : { key }),
              value: incoming.value,
              headers,
            },
          ],
        });
        return;
      } catch (sendError) {
        if (stopping) throw sendError;
        logger?.error(
          { err: sendError, topic: deadLetterTopic },
          "could not dead-letter a message; retrying",
        );
        await sleep(Math.min(maxDelayMs, baseDelayMs * 2 ** n));
      }
    }
  }

  async function settle(
    incoming: IncomingMessage,
    key: string | undefined,
  ): Promise<ConsumerResult> {
    const base = {
      eventId: incoming.headers["event_id"],
      topic: incoming.topic,
      partition: incoming.partition,
      offset: incoming.offset,
    };
    for (let attempt = 1; ; attempt++) {
      try {
        const status = await processOnce(options.pool, {
          consumer: options.consumer,
          registry: options.registry,
          message: incoming,
          handler: options.handler,
          ...(options.ordering === undefined ? {} : { ordering: options.ordering }),
        });
        return { ...base, status, attempts: attempt };
      } catch (error) {
        if (error instanceof PoisonMessageError) {
          logger?.error({ err: error, ...base }, "invalid message; dead-lettering");
          await deadLetter(incoming, key, "invalid_message", error, attempt);
          return { ...base, status: "dead_lettered", attempts: attempt };
        }
        // Shutting down: leave it uncommitted, so it is delivered again.
        if (isStopping()) throw error;
        if (attempt >= attempts) {
          logger?.error(
            { err: error, ...base, attempts: attempt },
            "handler kept failing; dead-lettering",
          );
          await deadLetter(incoming, key, "handler_failed", error, attempt);
          return { ...base, status: "dead_lettered", attempts: attempt };
        }
        logger?.warn({ err: error, ...base, attempt }, "handler failed; will retry");
        await sleep(
          Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2),
          undefined,
          { signal: stopSignal.signal },
        ).catch(() => undefined);
        if (isStopping()) throw error;
      }
    }
  }

  async function handle(message: {
    key: string;
    value: string;
    topic: string;
    partition: number;
    offset: bigint;
    headers: Map<string, string>;
    commit(): void | Promise<void>;
  }): Promise<void> {
    const incoming: IncomingMessage = {
      topic: message.topic,
      partition: message.partition,
      offset: message.offset,
      value: message.value,
      headers: Object.fromEntries(message.headers),
    };
    const eventType = incoming.headers["event_type"] ?? message.topic;
    const parent = contextFromKafkaHeaders(incoming.headers);
    // Looked up per message: a tracer taken at import time stays bound to
    // whichever provider was global then.
    const tracer = trace.getTracer("@uplifta/inbox");
    const result = await context.with(parent, () =>
      tracer.startActiveSpan(
        `consume ${eventType}`,
        {
          kind: SpanKind.CONSUMER,
          attributes: {
            "messaging.system": "kafka",
            "messaging.destination.name": message.topic,
            "messaging.consumer.group.name": options.consumer,
            "messaging.kafka.offset": Number(message.offset),
            ...(incoming.headers["event_id"] === undefined
              ? {}
              : { "messaging.message.id": incoming.headers["event_id"] }),
          },
        },
        async (span) => {
          try {
            const settled = await settle(incoming, message.key === "" ? undefined : message.key);
            span.setAttribute("uplifta.inbox.result", settled.status);
            if (settled.status === "dead_lettered") span.setStatus({ code: SpanStatusCode.ERROR });
            return settled;
          } finally {
            span.end();
          }
        },
      ),
    );
    await options.faults?.afterProcess?.();
    await message.commit();
    options.onResult?.(result);
  }

  return {
    async start() {
      stream = await kafka.consume({
        topics: options.topics,
        mode: "committed",
        fallbackMode: "earliest",
        autocommit: false,
        maxWaitTime: 500,
        sessionTimeout,
        heartbeatInterval: Math.max(500, Math.floor(sessionTimeout / 5)),
      });
      const messages = stream;
      loop = (async () => {
        for await (const message of messages) {
          // Leaving the loop would tear the stream down under `stop`, which then
          // fails and leaves connections open. What was fetched already is let
          // go by, uncommitted, so that it is delivered again.
          if (stopping) continue;
          inFlight = handle(message);
          await inFlight.catch((error: unknown) => {
            if (!isStopping()) throw error;
          });
        }
      })().catch((error: unknown) => {
        if (stopping) return;
        logger?.error({ err: error }, "consumer stopped on an error");
        // Outside this promise, so that what it throws is an uncaught error.
        setImmediate(() => options.onCrash?.(error));
      });
    },
    async stop() {
      stopping = true;
      stopSignal.abort();
      await inFlight.catch(() => undefined);
      await stream?.close();
      await loop;
      await kafka.close(true);
      await deadLetters.close();
    },
  };
}
