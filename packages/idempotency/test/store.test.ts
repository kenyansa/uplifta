import { createPool, migrate, type Pool } from "@uplifta/db";
import { createTestDatabase } from "@uplifta/test-utils";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createIdempotencyStore,
  idempotencyMigrations,
  isIdempotencyKey,
  pruneIdempotencyKeys,
  type Begun,
  type Claim,
  type IdempotencyStore,
  type StoredResponse,
} from "../src/index.ts";

let pool: Pool;
let store: IdempotencyStore;
beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "idempotency");
  await migrate({ url, sets: [idempotencyMigrations] });
  pool = createPool({ url, applicationName: "idempotency-test", max: 30 });
  store = createIdempotencyStore({ pool, lockMs: 60_000 });
});
afterAll(() => pool.end());

const request = (body = "{}", key: string = randomUUID(), principal = "user:a") => ({
  principal,
  key,
  parts: ["POST", "/gifts", Buffer.from(body)],
});
const created: StoredResponse = {
  status: 201,
  headers: { "content-type": "application/json" },
  body: Buffer.from('{"full_name":"Achieng Otieno"}'),
};
const claimOf = (begun: Begun): Claim => {
  if (begun.outcome !== "execute") throw new Error(`expected execute, got ${begun.outcome}`);
  return begun.claim;
};

describe("a key", () => {
  it("gives a repeat the first response, byte for byte", async () => {
    const r = request();
    expect(await store.complete(claimOf(await store.begin(r)), created)).toBe(true);
    for (let i = 0; i < 2; i++) {
      expect(await store.begin(r)).toEqual({ outcome: "replay", response: created });
    }
  });

  it("is refused for a different request, finished or not", async () => {
    const r = request('{"amount":1}');
    const other = request('{"amount":2}', r.key);
    const claim = claimOf(await store.begin(r));
    expect(await store.begin(other)).toEqual({ outcome: "mismatch" });
    await store.release(claim);
    expect(await store.begin(other)).toEqual({ outcome: "mismatch" });
    await store.complete(claimOf(await store.begin(r)), created);
    expect(await store.begin(other)).toEqual({ outcome: "mismatch" });
    const shifted = { ...r, parts: ["POST/", "gifts", '{"amount":1}'] };
    expect(await store.begin(shifted)).toEqual({ outcome: "mismatch" });
  });

  it("belongs to its sender", async () => {
    const r = request();
    await store.complete(claimOf(await store.begin(r)), created);
    expect((await store.begin({ ...r, principal: "user:b" })).outcome).toBe("execute");
  });

  it("lets one of many through, however close together", async () => {
    const r = request();
    const begun = await Promise.all(Array.from({ length: 25 }, () => store.begin(r)));
    expect(begun.filter((b) => b.outcome === "execute")).toHaveLength(1);
    expect(begun.filter((b) => b.outcome === "in_progress")).toHaveLength(24);
  });

  it("is free again once released, or once its execution is taken for dead", async () => {
    const r = request();
    await store.release(claimOf(await store.begin(r)));
    expect((await store.begin(r)).outcome).toBe("execute");

    const hasty = createIdempotencyStore({ pool, lockMs: 1 });
    const dead = request();
    const first = claimOf(await hasty.begin(dead));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = claimOf(await store.begin(dead));
    // The first was only slow. It may no longer say how it ended, nor unlock.
    expect(await store.complete(first, { ...created, status: 500 })).toBe(false);
    await store.release(first);
    expect((await store.begin(dead)).outcome).toBe("in_progress");
    expect(await store.complete(second, created)).toBe(true);
    expect(await store.begin(dead)).toMatchObject({ response: { status: 201 } });
  });

  it("must be long enough not to be guessed", () => {
    expect(isIdempotencyKey(randomUUID())).toBe(true);
    for (const bad of ["", "1", "short-key", "x".repeat(129), "sixteen chars and spaces"]) {
      expect(isIdempotencyKey(bad), bad).toBe(false);
    }
  });
});

it("the table gives nothing away: not the key, the request or the response", async () => {
  const r = request('{"phone":"+254712345678"}');
  await store.complete(claimOf(await store.begin(r)), created);
  const { rows } = await pool.query<Record<string, unknown>>("SELECT * FROM idempotency_keys");
  const everything = rows
    .flatMap((row) => Object.values(row))
    .map((v) => (Buffer.isBuffer(v) ? v.toString("latin1") : String(v)))
    .join("\n");
  for (const secret of [r.key, "254712345678", "Achieng"]) {
    expect(everything).not.toContain(secret);
  }
});

it("old keys are pruned, but not while their request runs", async () => {
  const done = request();
  const running = request();
  await store.complete(claimOf(await store.begin(done)), created);
  await store.begin(running);
  await pool.query(
    "UPDATE idempotency_keys SET created_at = now() - interval '25 hours', locked_until = CASE WHEN response IS NULL THEN locked_until ELSE now() END",
  );
  expect(await pruneIdempotencyKeys(pool, { retentionHours: 24 })).toBeGreaterThan(0);
  expect((await store.begin(done)).outcome).toBe("execute");
  expect((await store.begin(running)).outcome).toBe("in_progress");
});
