import type { EventDefinition, EventOf, EventRegistry } from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient } from "@uplifta/db";

/** A message as received from a broker. */
export interface IncomingMessage {
  topic: string;
  partition: number;
  offset: bigint;
  /** The wire event as JSON. */
  value: string;
  headers: Record<string, string>;
}

export interface HandlerContext {
  consumer: string;
  message: IncomingMessage;
  /**
   * With ordering "latest-wins": the last version applied for this aggregate,
   * or undefined for its first event. A handler that needs every version can
   * throw on a gap, and the message is retried later.
   */
  previousVersion: number | undefined;
}

/**
 * Does the consumer's work. It runs inside the inbox transaction: put all of
 * its database work on `client`. Work outside the database (HTTP calls,
 * sending SMS) cannot be rolled back and needs its own idempotency (§5.2).
 */
export type Handler<D extends EventDefinition> = (
  client: PoolClient,
  event: EventOf<D>,
  context: HandlerContext,
) => Promise<void>;

/**
 * - "any" (default): every event is handled once, in arrival order.
 * - "latest-wins": an event older than or equal to one already applied for
 *   its aggregate is skipped and recorded as stale. For state that each
 *   event replaces, such as read models.
 */
export type Ordering = "any" | "latest-wins";

export type ProcessResult = "processed" | "duplicate" | "stale";

/** A message that can never be processed: not JSON, not a known event, or invalid. */
export class PoisonMessageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PoisonMessageError";
  }
}

export interface ProcessOptions<D extends EventDefinition> {
  /** The consumer's name: one inbox history per consumer. */
  consumer: string;
  registry: EventRegistry<D>;
  message: IncomingMessage;
  handler: Handler<D>;
  ordering?: Ordering;
}

/**
 * Handles one message at most once per consumer (ADR-0004): records it in
 * the inbox and runs the handler in one transaction. A message already
 * recorded is skipped. If the handler throws, nothing is recorded and the
 * error is rethrown, so the message can be retried.
 */
export async function processOnce<D extends EventDefinition>(
  pool: Pool,
  options: ProcessOptions<D>,
): Promise<ProcessResult> {
  const { consumer, registry, message, handler } = options;
  let event: EventOf<D>;
  try {
    event = registry.parse(JSON.parse(message.value));
  } catch (error) {
    throw new PoisonMessageError(
      `Cannot process message at ${message.topic}/${String(message.partition)}/${String(message.offset)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const topic = registry.find(event.type, event.version)?.topic ?? message.topic;

  return withTransaction(pool, async (client) => {
    const recorded = await client.query(
      `INSERT INTO inbox (consumer, message_id, event_type, aggregate_id, aggregate_version, status,
                          topic, kafka_partition, kafka_offset)
       VALUES ($1, $2, $3, $4, $5, 'processed', $6, $7, $8)
       ON CONFLICT (consumer, message_id) DO NOTHING`,
      [
        consumer,
        event.event_id,
        event.type,
        event.aggregate_id,
        event.aggregate_version,
        message.topic,
        message.partition,
        message.offset,
      ],
    );
    if (recorded.rowCount === 0) return "duplicate";

    let previousVersion: number | undefined;
    if (options.ordering === "latest-wins") {
      await client.query(
        `INSERT INTO inbox_aggregate_versions (consumer, topic, aggregate_id, version)
         VALUES ($1, $2, $3, 0) ON CONFLICT DO NOTHING`,
        [consumer, topic, event.aggregate_id],
      );
      const { rows } = await client.query<{ version: bigint }>(
        `SELECT version FROM inbox_aggregate_versions
         WHERE consumer = $1 AND topic = $2 AND aggregate_id = $3 FOR UPDATE`,
        [consumer, topic, event.aggregate_id],
      );
      const applied = Number(rows[0]?.version ?? 0n);
      if (event.aggregate_version <= applied) {
        await client.query(
          "UPDATE inbox SET status = 'stale' WHERE consumer = $1 AND message_id = $2",
          [consumer, event.event_id],
        );
        return "stale";
      }
      previousVersion = applied === 0 ? undefined : applied;
    }

    await handler(client, event, { consumer, message, previousVersion });

    if (options.ordering === "latest-wins") {
      await client.query(
        "UPDATE inbox_aggregate_versions SET version = $4 WHERE consumer = $1 AND topic = $2 AND aggregate_id = $3",
        [consumer, topic, event.aggregate_id, event.aggregate_version],
      );
    }
    return "processed";
  });
}
