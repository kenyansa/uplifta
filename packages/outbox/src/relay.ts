import { setTimeout as sleep } from "node:timers/promises";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { OutboxMessage, Publisher } from "./publisher.ts";

/** Namespace for the relay's per-key advisory locks (two-int form). */
const KEY_LOCK_CLASS = 0x0b0c;

// Claiming a batch takes three statements in one transaction.
//
// FOR UPDATE SKIP LOCKED alone does not keep an aggregate's events in order:
// a relay can skip v3 (locked by another relay), and a moment later claim v4
// once that relay commits, sending v4 before v3. So each aggregate (message
// key) is claimed as a whole, under an advisory lock held until commit:
//
// 1. CANDIDATES: the keys of the oldest unsent rows.
// 2. LOCK_KEYS: try-lock each key; keep the ones no other relay holds.
// 3. CLAIM: a new statement, so its snapshot is taken after the locks: every
//    row the previous holder sent is already visible as sent. It takes the
//    earliest unsent rows of the held keys only. The NOT EXISTS guard refuses
//    any row with an earlier unsent row of its key outside this batch, so a
//    row skipped for any reason can never be overtaken.
const CANDIDATES = `
  SELECT message_key FROM outbox
  WHERE published_at IS NULL
  ORDER BY seq
  LIMIT $1`;

const LOCK_KEYS = `
  SELECT key FROM unnest($1::text[]) WITH ORDINALITY AS t(key, i)
  WHERE pg_try_advisory_xact_lock(${String(KEY_LOCK_CLASS)}, hashtext(key))
  ORDER BY i`;

const CLAIM = `
  WITH batch AS (
    SELECT seq, event_id, topic, message_key, event_type, payload, headers
    FROM outbox
    WHERE published_at IS NULL AND message_key = ANY($1::text[])
    ORDER BY seq
    LIMIT $2
    FOR UPDATE SKIP LOCKED)
  SELECT * FROM batch b
  WHERE NOT EXISTS (
    SELECT 1 FROM outbox e
    WHERE e.message_key = b.message_key AND e.published_at IS NULL AND e.seq < b.seq
      AND e.seq NOT IN (SELECT seq FROM batch))
  ORDER BY seq`;

interface Row {
  seq: bigint;
  event_id: string;
  topic: string;
  message_key: string;
  event_type: string;
  payload: unknown;
  headers: Record<string, string>;
}

export interface RelayLogger {
  error(obj: object, msg: string): void;
}

export interface RelayOptions {
  pool: Pool;
  publisher: Publisher;
  /** Rows per transaction. Default 100. */
  batchSize?: number;
  /** Wait between polls when the outbox is empty. Default 200 ms. */
  pollIntervalMs?: number;
  /** Longest wait after repeated failures. Default 30 s. */
  maxBackoffMs?: number;
  logger?: RelayLogger;
  /** Fault injection for tests: called at the two points where a crash matters. */
  faults?: {
    afterClaim?: () => void | Promise<void>;
    afterPublish?: () => void | Promise<void>;
  };
}

export interface Relay {
  /** Publishes one batch. Returns how many events were sent; throws if publishing failed. */
  runOnce(): Promise<number>;
  /** Polls until stop(). Failures are logged and retried with backoff. */
  start(): void;
  /** Stops polling and waits for the batch in progress to finish. */
  stop(): Promise<void>;
}

function toMessage(row: Row): OutboxMessage {
  return {
    eventId: row.event_id,
    eventType: row.event_type,
    topic: row.topic,
    key: row.message_key,
    value: JSON.stringify(row.payload),
    headers: row.headers,
  };
}

async function recordFailure(db: Queryable, seqs: bigint[], error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  await db.query(
    `UPDATE outbox SET attempts = attempts + 1, last_error = $2
     WHERE seq = ANY($1::bigint[]) AND published_at IS NULL`,
    [seqs, message],
  );
}

/**
 * The outbox relay (ADR-0004). Each batch is one transaction: claim rows,
 * publish them and wait for the broker's acknowledgement, mark them sent,
 * commit. A crash before the commit leaves the rows unsent and unlocked, so
 * the next relay sends them: delivery is at least once, and consumers
 * deduplicate with the inbox. A row that fails to publish is never skipped,
 * since skipping would reorder its aggregate's events.
 */
export function createRelay(options: RelayOptions): Relay {
  const { pool, publisher, faults, logger } = options;
  const batchSize = options.batchSize ?? 100;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;

  async function runOnce(): Promise<number> {
    let failure: { error: unknown } | undefined;
    const sent = await withTransaction(pool, async (client) => {
      const candidates = await client.query<{ message_key: string }>(CANDIDATES, [batchSize * 4]);
      const keys = [...new Set(candidates.rows.map((r) => r.message_key))];
      if (keys.length === 0) return 0;
      const held = await client.query<{ key: string }>(LOCK_KEYS, [keys]);
      if (held.rows.length === 0) return 0;
      const { rows } = await client.query<Row>(CLAIM, [held.rows.map((r) => r.key), batchSize]);
      if (rows.length === 0) return 0;
      const seqs = rows.map((r) => r.seq);
      await faults?.afterClaim?.();
      try {
        await publisher.publish(rows.map(toMessage));
      } catch (error) {
        // Record it while still holding the key locks, then commit that.
        failure = { error };
        await recordFailure(client, seqs, error);
        return 0;
      }
      await faults?.afterPublish?.();
      await client.query(
        "UPDATE outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE seq = ANY($1::bigint[])",
        [seqs],
      );
      return rows.length;
    });
    if (failure) throw failure.error;
    return sent;
  }

  let running: Promise<void> | undefined;
  let stopping: AbortController | undefined;

  async function loop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let wait = 0;
      try {
        const sent = await runOnce();
        failures = 0;
        if (sent === 0) wait = pollIntervalMs;
      } catch (error) {
        failures += 1;
        wait = Math.min(maxBackoffMs, pollIntervalMs * 2 ** failures) * (0.5 + Math.random() / 2);
        logger?.error({ err: error, failures }, "outbox relay failed to publish; will retry");
      }
      if (wait > 0) await sleep(wait, undefined, { signal }).catch(() => undefined);
    }
  }

  return {
    runOnce,
    start() {
      if (running) return;
      stopping = new AbortController();
      running = loop(stopping.signal);
    },
    async stop() {
      stopping?.abort();
      await running;
      running = undefined;
    },
  };
}

/** Deletes sent rows older than the retention. Never touches unsent rows. Returns rows deleted. */
export async function pruneOutbox(
  db: Queryable,
  options: { retentionDays: number; batchSize?: number },
): Promise<number> {
  const result = await db.query(
    `DELETE FROM outbox WHERE seq IN (
       SELECT seq FROM outbox
       WHERE published_at IS NOT NULL AND published_at < now() - make_interval(days => $1)
       LIMIT $2)`,
    [options.retentionDays, options.batchSize ?? 10_000],
  );
  return result.rowCount ?? 0;
}
