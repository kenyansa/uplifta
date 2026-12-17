import { encodeEvent, type EventDefinition, type EventOf } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import { injectKafkaHeaders } from "@uplifta/logger";

/** An event that is ready for the outbox. Make it with `prepare`. */
export interface OutboxRow {
  event_id: string;
  topic: string;
  message_key: string;
  event_type: string;
  payload: object;
  headers: Record<string, string>;
}

/**
 * Validates and encodes an event, so nothing invalid is ever stored. The
 * current trace context goes with it, so the consumer's work joins the trace
 * of the request that caused it, not the relay's poll.
 */
export function prepare<D extends EventDefinition>(definition: D, event: EventOf<D>): OutboxRow {
  return {
    event_id: event.event_id,
    topic: definition.topic,
    message_key: event.aggregate_id,
    event_type: definition.type,
    payload: encodeEvent(definition, event),
    headers: Object.fromEntries(
      Object.entries(injectKafkaHeaders({})).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  };
}

/** `enqueue` for many events in one query. They are sent in this order. */
export async function enqueueAll(client: Queryable, rows: readonly OutboxRow[]): Promise<void> {
  if (rows.length === 0) return;
  await client.query(
    `INSERT INTO outbox (event_id, topic, message_key, event_type, payload, headers)
     SELECT (e->>'event_id')::uuid, e->>'topic', e->>'message_key', e->>'event_type',
            e->'payload', e->'headers'
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS given (e, n) ORDER BY n`,
    [JSON.stringify(rows)],
  );
}

/**
 * Adds an event to the outbox. Call it with the client of the transaction
 * that makes the state change, after writing the aggregate, so the event is
 * sent if and only if the change commits (ADR-0004).
 */
export const enqueue = <D extends EventDefinition>(
  client: Queryable,
  definition: D,
  event: EventOf<D>,
): Promise<void> => enqueueAll(client, [prepare(definition, event)]);
