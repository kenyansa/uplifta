import { readFileSync } from "node:fs";
import "@uplifta/test-utils";
import {
  ALERTMANAGER_IMAGE,
  PROMETHEUS_IMAGE,
  POSTGRES_IMAGE,
  RABBITMQ_IMAGE,
  MAILPIT_IMAGE,
  REDIS_IMAGE,
  REDPANDA_IMAGE,
  VAULT_IMAGE,
  createTestDatabase,
} from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DbError, createPool, migrate, withTransaction, type Pool } from "../src/index.ts";

const fixtures = (name: string) => new URL(`./fixtures/${name}/`, import.meta.url).pathname;

let url: string;
let pool: Pool;
beforeAll(async () => {
  url = await createTestDatabase(inject("pgUrl"), "db");
  pool = createPool({ url, applicationName: "db-test" });
});
afterAll(async () => {
  await pool.end();
});

describe("createPool", () => {
  it("returns BIGINT as bigint, exactly, beyond 2^53 (ADR-0003)", async () => {
    const { rows } = await pool.query<{ big: bigint; neg: bigint }>(
      "SELECT 9223372036854775807::bigint AS big, (-9007199254740993)::bigint AS neg",
    );
    expect(rows[0]).toEqual({ big: 9223372036854775807n, neg: -9007199254740993n });
  });

  it("returns NUMERIC as a string, never a float", async () => {
    const { rows } = await pool.query<{ n: unknown }>("SELECT 0.1::numeric + 0.2::numeric AS n");
    expect(rows[0]?.n).toBe("0.3");
  });

  it("sets application_name, so connections are identifiable in pg_stat_activity", async () => {
    const { rows } = await pool.query<{ name: string }>(
      "SELECT current_setting('application_name') AS name",
    );
    expect(rows[0]?.name).toBe("db-test");
  });

  it("does not change pg's global type parsers", async () => {
    const pg = await import("pg");
    const parse = pg.default.types.getTypeParser(pg.default.types.builtins.INT8) as (
      v: string,
    ) => unknown;
    expect(parse("12")).toBe("12");
  });
});

describe("withTransaction", () => {
  beforeAll(async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS tx_test (id int PRIMARY KEY, v int NOT NULL)");
  });

  it("commits when the function returns, and returns its value", async () => {
    const result = await withTransaction(pool, async (client) => {
      await client.query("INSERT INTO tx_test VALUES (1, 10)");
      return "done";
    });
    expect(result).toBe("done");
    const { rows } = await pool.query("SELECT v FROM tx_test WHERE id = 1");
    expect(rows).toEqual([{ v: 10 }]);
  });

  it("rolls back everything when the function throws, and rethrows", async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await client.query("INSERT INTO tx_test VALUES (2, 20)");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const { rows } = await pool.query("SELECT * FROM tx_test WHERE id = 2");
    expect(rows).toEqual([]);
  });

  it("releases the connection even on failure", async () => {
    const small = createPool({ url, applicationName: "db-test-small", max: 1 });
    try {
      for (let i = 0; i < 5; i++) {
        await expect(
          withTransaction(small, () => Promise.reject(new Error("x"))),
        ).rejects.toThrow();
      }
      await expect(
        withTransaction(
          small,
          async (c) => (await c.query<{ one: number }>("SELECT 1 AS one")).rows,
        ),
      ).resolves.toEqual([{ one: 1 }]);
    } finally {
      await small.end();
    }
  });

  it("serializable: retries a serialization failure until it succeeds", async () => {
    await pool.query("CREATE TABLE IF NOT EXISTS counter (id int PRIMARY KEY, n int NOT NULL)");
    await pool.query("INSERT INTO counter VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET n = 0");
    // 20 concurrent read-modify-write increments. Under SERIALIZABLE most
    // conflict; with retries every one must land exactly once.
    let attempts = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withTransaction(
          pool,
          async (client) => {
            attempts += 1;
            const { rows } = await client.query<{ n: number }>(
              "SELECT n FROM counter WHERE id = 1",
            );
            await new Promise((r) => setTimeout(r, 5));
            await client.query("UPDATE counter SET n = $1 WHERE id = 1", [(rows[0]?.n ?? 0) + 1]);
          },
          { isolation: "serializable", retries: 50 },
        ),
      ),
    );
    const { rows } = await pool.query("SELECT n FROM counter WHERE id = 1");
    expect(rows).toEqual([{ n: 20 }]);
    expect(attempts).toBeGreaterThan(20); // conflicts really happened and were retried
  });

  it("does not retry other errors", async () => {
    let attempts = 0;
    await expect(
      withTransaction(
        pool,
        async (client) => {
          attempts += 1;
          await client.query("INSERT INTO tx_test VALUES (1, 1)"); // duplicate key
        },
        { isolation: "serializable", retries: 5 },
      ),
    ).rejects.toMatchObject({ code: "23505" });
    expect(attempts).toBe(1);
  });

  it("gives up after the retry budget with a DbError", async () => {
    let attempts = 0;
    const err = await withTransaction(
      pool,
      async (client) => {
        attempts += 1;
        await client.query("SELECT 1");
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      },
      { isolation: "serializable", retries: 3 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect(err).toMatchObject({ code: "RETRIES_EXHAUSTED" });
    expect(attempts).toBe(4);
  });
});

describe("migrate", () => {
  it("applies SQL migrations in order, and a second run does nothing", async () => {
    const db = await createTestDatabase(inject("pgUrl"), "mig");
    const first = await migrate({
      url: db,
      sets: [{ name: "app", dir: fixtures("migrations-a") }],
    });
    expect(first).toEqual({
      app: ["1765700000000_create-widgets", "1765700000001_add-widget-name"],
    });
    const second = await migrate({
      url: db,
      sets: [{ name: "app", dir: fixtures("migrations-a") }],
    });
    expect(second).toEqual({ app: [] });
    const p = createPool({ url: db, applicationName: "mig" });
    const { rows } = await p.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'widgets' ORDER BY ordinal_position",
    );
    await p.end();
    expect(rows.map((r: { column_name: string }) => r.column_name)).toEqual([
      "id",
      "amount_minor",
      "ratio",
      "name",
    ]);
  });

  it("keeps a separate history per set, so packages and services do not clash", async () => {
    const db = await createTestDatabase(inject("pgUrl"), "mig");
    await migrate({ url: db, sets: [{ name: "one", dir: fixtures("migrations-a") }] });
    const p = createPool({ url: db, applicationName: "mig" });
    const { rows } = await p.query<{ n: bigint }>("SELECT count(*) AS n FROM pgmigrations_one");
    await p.end();
    expect(rows[0]?.n).toBe(2n);
  });

  it("is all or nothing: a failing migration leaves no trace of the batch", async () => {
    const db = await createTestDatabase(inject("pgUrl"), "mig");
    await expect(
      migrate({ url: db, sets: [{ name: "app", dir: fixtures("migrations-broken") }] }),
    ).rejects.toThrow(/this_function_does_not_exist/);
    const p = createPool({ url: db, applicationName: "mig" });
    const { rows } = await p.query(
      "SELECT table_name FROM information_schema.tables WHERE table_name IN ('good_table', 'bad_table')",
    );
    await p.end();
    expect(rows).toEqual([]);
  });

  it("is safe when several replicas start at once: each migration applies once", async () => {
    const db = await createTestDatabase(inject("pgUrl"), "mig");
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        migrate({ url: db, sets: [{ name: "app", dir: fixtures("migrations-a") }] }),
      ),
    );
    const applied = results.flatMap((r) => r["app"] ?? []);
    expect(applied.sort()).toEqual([
      "1765700000000_create-widgets",
      "1765700000001_add-widget-name",
    ]);
  });
});

describe("test images", () => {
  it("are the same as the local stack's (infra/docker-compose.yml)", () => {
    const compose = readFileSync(
      new URL("../../../infra/docker-compose.yml", import.meta.url),
      "utf8",
    );
    expect(compose).toContain(`image: ${POSTGRES_IMAGE}`);
    expect(compose).toContain(`image: ${REDIS_IMAGE}`);
    expect(compose).toContain(`image: ${MAILPIT_IMAGE}`);
    expect(compose).toContain(`image: ${REDPANDA_IMAGE}`);
    expect(compose).toContain(`image: ${VAULT_IMAGE}`);
    expect(compose).toContain(`image: ${RABBITMQ_IMAGE}`);
    expect(compose).toContain(`image: ${PROMETHEUS_IMAGE}`);
    expect(compose).toContain(`image: ${ALERTMANAGER_IMAGE}`);
  });
});
