import pg from "pg";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
/** Anything that runs a query: the pool, or a client inside a transaction. */
export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

const INT8_OID = 20;
const INT8_ARRAY_OID = 1016;

// BIGINT columns hold money in minor units (ADR-0003). pg returns them as
// strings by default, and Number() would silently lose precision past 2^53,
// so this pool returns them as bigint. NUMERIC stays a string (reporting
// views only). Scoped to this pool: pg's global parsers are left alone.
const parseInt8Array = (value: string): bigint[] =>
  value === "{}"
    ? []
    : value
        .slice(1, -1)
        .split(",")
        .map((v) => BigInt(v));

// pg types the lookup loosely (an enum in, `any` out); pin it to what it does.
const builtinParser = pg.types.getTypeParser as unknown as (
  oid: number,
  format?: "text" | "binary",
) => (value: string) => unknown;

const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => {
    if (oid === INT8_OID) return (value: string) => BigInt(value);
    if (oid === INT8_ARRAY_OID) return parseInt8Array;
    return builtinParser(oid, format);
  }) as pg.CustomTypesConfig["getTypeParser"],
};

export interface PoolOptions {
  /** postgres://role:password@host:port/database */
  url: string;
  /** Shown in pg_stat_activity: the service name. */
  applicationName: string;
  max?: number;
  /** Abort any single statement after this long. Default 30 s. */
  statementTimeoutMs?: number;
  /**
   * Called when an idle connection fails (e.g. Postgres restarts). The pool
   * replaces the connection; without a listener Node would crash the process.
   */
  onIdleError?: (error: Error) => void;
}

/** A connection pool for one service's own database (ADR-0001). */
export function createPool(options: PoolOptions): Pool {
  const pool = new pg.Pool({
    connectionString: options.url,
    application_name: options.applicationName,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 30_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    types,
  });
  pool.on("error", options.onIdleError ?? (() => undefined));
  return pool;
}
