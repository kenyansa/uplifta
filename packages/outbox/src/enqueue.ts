import { encodeEvent, type EventDefinition, type EventOf } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import { injectKafkaHeaders } from "@uplifta/logger";

/**
 * Adds an event to the outbox. Call it with the client of the transaction
 * that makes the state change, after writing the aggregate, so the event is
 * sent if and only if the change commits (ADR-0004).
 *
 * The event is validated and encoded here, so nothing invalid is ever stored.
 * The current trace context is saved with it, so the consumer's work joins
 * the trace of the request that caused it, not the relay's poll.
 */
export async function enqueue<D extends EventDefinition>(
  client: Queryable,
  definition: D,
  event: EventOf<D>,
): Promise<void> {
  const wire = encodeEvent(definition, event);
  const headers = Object.fromEntries(
    Object.entries(injectKafkaHeaders({})).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  await client.query(
    `INSERT INTO outbox (event_id, topic, message_key, event_type, payload, headers)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [
      event.event_id,
      definition.topic,
      event.aggregate_id,
      definition.type,
      JSON.stringify(wire),
      JSON.stringify(headers),
    ],
  );
}
