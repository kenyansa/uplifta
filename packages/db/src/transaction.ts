import { setTimeout as sleep } from "node:timers/promises";
import { DbError } from "./errors.ts";
import type { Pool, PoolClient } from "./pool.ts";

export type Isolation = "read committed" | "repeatable read" | "serializable";

export interface TransactionOptions {
  /** Default "read committed". Use "serializable" for funds checks without row locks (§5.3). */
  isolation?: Isolation;
  /**
   * How many times to retry on a serialization failure (40001) or deadlock
   * (40P01). Default 5 for serializable and repeatable read, 0 otherwise.
   * The function must be safe to run again: keep side effects outside the
   * database (HTTP calls, publishing) out of it.
   */
  retries?: number;
  readOnly?: boolean;
}

const RETRYABLE = new Set(["40001", "40P01"]);

function sqlState(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Runs `fn` in one transaction on one connection: commits if it returns,
 * rolls back and rethrows if it throws. Always releases the connection.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const isolation = options.isolation ?? "read committed";
  const retries = options.retries ?? (isolation === "read committed" ? 0 : 5);
  const begin = `BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}${options.readOnly === true ? " READ ONLY" : ""}`;

  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query(begin);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true; // the connection is unusable; do not return it to the pool
      }
      if (!RETRYABLE.has(sqlState(error) ?? "")) throw error;
      if (attempt >= retries) {
        throw new DbError(
          "RETRIES_EXHAUSTED",
          `Transaction still conflicting after ${String(retries + 1)} attempts`,
          { cause: error },
        );
      }
    } finally {
      client.release(broken);
    }
    // Exponential backoff with full jitter: 0..(5 ms * 2^attempt), capped at 500 ms.
    await sleep(Math.random() * Math.min(500, 5 * 2 ** attempt));
  }
}
