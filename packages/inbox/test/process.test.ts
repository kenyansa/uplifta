import type { Pool } from "@uplifta/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { PoisonMessageError, processOnce, type HandlerContext } from "../src/index.ts";
import {
  applyEffect,
  asMessage,
  auditEvents,
  consumerDatabase,
  effectCount,
  makeEvent,
  type TestEvent,
} from "./helpers.ts";

let pool: Pool;
beforeAll(async () => {
  ({ pool } = await consumerDatabase(inject("pgUrl")));
});
afterAll(async () => {
  await pool.end();
});

const effect = async (
  client: Parameters<Parameters<typeof processOnce>[1]["handler"]>[0],
  event: TestEvent,
) => {
  await applyEffect(client, event);
};

describe("processOnce", () => {
  it("runs the handler and records the message in one transaction", async () => {
    const event = makeEvent("p-basic");
    const result = await processOnce(pool, {
      consumer: "c1",
      registry: auditEvents,
      message: asMessage(event),
      handler: effect,
    });
    expect(result).toBe("processed");
    expect(await effectCount(pool, "p-basic")).toBe(1);
    const { rows } = await pool.query("SELECT consumer, status FROM inbox WHERE message_id = $1", [
      event.event_id,
    ]);
    expect(rows).toEqual([{ consumer: "c1", status: "processed" }]);
  });

  it("the same event delivered twice: the effect happens once (PLAN 0.7)", async () => {
    const event = makeEvent("p-twice");
    const args = {
      consumer: "c1",
      registry: auditEvents,
      message: asMessage(event),
      handler: effect,
    };
    expect(await processOnce(pool, args)).toBe("processed");
    expect(await processOnce(pool, args)).toBe("duplicate");
    expect(await effectCount(pool, "p-twice")).toBe(1);
  });

  it("the same event delivered ten times at once: the effect happens once", async () => {
    const event = makeEvent("p-concurrent");
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        processOnce(pool, {
          consumer: "c1",
          registry: auditEvents,
          message: asMessage(event),
          handler: effect,
        }),
      ),
    );
    expect(results.filter((r) => r === "processed")).toHaveLength(1);
    expect(results.filter((r) => r === "duplicate")).toHaveLength(9);
    expect(await effectCount(pool, "p-concurrent")).toBe(1);
  });

  it("each consumer processes the event once on its own", async () => {
    const event = makeEvent("p-two-consumers");
    for (const consumer of ["ledger", "insights", "ledger", "insights"]) {
      await processOnce(pool, {
        consumer,
        registry: auditEvents,
        message: asMessage(event),
        handler: effect,
      });
    }
    expect(await effectCount(pool, "p-two-consumers")).toBe(2);
  });

  it("a failing handler leaves no record, so redelivery processes it", async () => {
    const event = makeEvent("p-fails");
    const failing = async (client: Parameters<typeof effect>[0], e: TestEvent) => {
      await applyEffect(client, e);
      throw new Error("downstream unavailable");
    };
    await expect(
      processOnce(pool, {
        consumer: "c1",
        registry: auditEvents,
        message: asMessage(event),
        handler: failing,
      }),
    ).rejects.toThrow("downstream unavailable");
    expect(await effectCount(pool, "p-fails")).toBe(0);
    expect(
      await processOnce(pool, {
        consumer: "c1",
        registry: auditEvents,
        message: asMessage(event),
        handler: effect,
      }),
    ).toBe("processed");
    expect(await effectCount(pool, "p-fails")).toBe(1);
  });

  it.each([
    ["not JSON", "{oops"],
    ["not an event", JSON.stringify({ hello: "world" })],
    [
      "an unknown event",
      JSON.stringify({ ...JSON.parse(asMessage(makeEvent("x")).value), version: 99 }),
    ],
    [
      "an event with raw PII",
      JSON.stringify({
        ...JSON.parse(asMessage(makeEvent("x")).value),
        payload: { phone: "+254712345678" },
      }),
    ],
  ])("refuses %s as a poison message, without touching the database", async (_, value) => {
    const message = { ...asMessage(makeEvent("p-poison")), value };
    await expect(
      processOnce(pool, { consumer: "c1", registry: auditEvents, message, handler: effect }),
    ).rejects.toBeInstanceOf(PoisonMessageError);
    expect(await effectCount(pool, "p-poison")).toBe(0);
  });
});

describe("processOnce with ordering: latest-wins (ADR-0004 point 6)", () => {
  it("skips an event older than one already applied, and records it as stale", async () => {
    const v1 = makeEvent("p-order", 1);
    const v2 = makeEvent("p-order", 2);
    const opts = {
      consumer: "readmodel",
      registry: auditEvents,
      handler: effect,
      ordering: "latest-wins",
    } as const;
    expect(await processOnce(pool, { ...opts, message: asMessage(v2) })).toBe("processed");
    expect(await processOnce(pool, { ...opts, message: asMessage(v1) })).toBe("stale");
    const { rows } = await pool.query<{ n: number; last_version: number }>(
      "SELECT n, last_version FROM effects WHERE aggregate_id = 'p-order'",
    );
    expect(rows).toEqual([{ n: 1, last_version: 2 }]);
    const status = await pool.query("SELECT status FROM inbox WHERE message_id = $1", [
      v1.event_id,
    ]);
    expect(status.rows).toEqual([{ status: "stale" }]);
  });

  it("tells the handler the previous version, so it can act on a gap", async () => {
    const seen: (number | undefined)[] = [];
    const recording = async (
      client: Parameters<typeof effect>[0],
      e: TestEvent,
      ctx: HandlerContext,
    ) => {
      seen.push(ctx.previousVersion);
      await applyEffect(client, e);
    };
    const opts = {
      consumer: "readmodel",
      registry: auditEvents,
      handler: recording,
      ordering: "latest-wins",
    } as const;
    for (const v of [1, 2, 5])
      await processOnce(pool, { ...opts, message: asMessage(makeEvent("p-gap", v)) });
    expect(seen).toEqual([undefined, 1, 2]); // the handler saw 2 -> 5 and could have waited
  });

  it("without ordering, every event is handled once, whatever its version", async () => {
    for (const v of [2, 1]) {
      await processOnce(pool, {
        consumer: "audit",
        registry: auditEvents,
        message: asMessage(makeEvent("p-any", v)),
        handler: effect,
      });
    }
    expect(await effectCount(pool, "p-any")).toBe(2);
  });
});
