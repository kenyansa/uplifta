import { runner } from "node-pg-migrate";
import pg from "pg";

export interface MigrationSet {
  /** Names the history table, `pgmigrations_<name>`: "outbox", "inbox", or the service. */
  name: string;
  /** Directory of plain SQL files: `<timestamp>_<name>.sql` with `-- Up Migration` / `-- Down Migration`. */
  dir: string;
}

export interface MigrateOptions {
  url: string;
  /** Applied in this order. Shared packages first, then the service's own. */
  sets: readonly MigrationSet[];
  log?: (message: string) => void;
}

const SET_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * Brings a database up to date. Each set keeps its own history table, so a
 * shared package (outbox, inbox) and the service never clash over timestamps.
 * Each set's pending migrations run in one transaction (all or nothing).
 * Replicas starting together wait on an advisory lock, so every migration
 * applies once. Returns the names applied, per set.
 */
export async function migrate(options: MigrateOptions): Promise<Record<string, string[]>> {
  const log = options.log ?? (() => undefined);
  const logger = { debug: () => undefined, info: log, warn: log, error: log };
  const applied: Record<string, string[]> = {};
  const client = new pg.Client({ connectionString: options.url, application_name: "migrate" });
  await client.connect();
  try {
    for (const set of options.sets) {
      if (!SET_NAME.test(set.name)) throw new Error(`Invalid migration set name: ${set.name}`);
      const ran = await runner({
        dbClient: client,
        dir: set.dir,
        migrationsTable: `pgmigrations_${set.name}`,
        direction: "up",
        checkOrder: true,
        singleTransaction: true,
        advisoryLockMode: "wait",
        logger,
      });
      applied[set.name] = ran.map((m) => m.name);
    }
  } finally {
    await client.end();
  }
  return applied;
}
