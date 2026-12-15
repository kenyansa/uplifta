import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isUuidV7, uuidV7, uuidV7Time } from "../src/index.ts";

const FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidV7 (RFC 9562)", () => {
  it("has the v7 layout: version nibble 7, variant bits 10", () => {
    for (let i = 0; i < 1000; i++) expect(uuidV7()).toMatch(FORMAT);
  });

  it("carries its creation time in the first 48 bits", () => {
    const before = Date.now();
    const id = uuidV7();
    const after = Date.now();
    const t = uuidV7Time(id).getTime();
    // The counter may borrow up to a millisecond ahead under heavy bursts.
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(after + 1);
  });

  // CPU-bound: allow for a machine busy with other test projects' containers.
  it(
    "is strictly increasing within one process, even in a tight burst",
    { timeout: 30_000 },
    () => {
      const ids = Array.from({ length: 50_000 }, () => uuidV7());
      for (let i = 1; i < ids.length; i++) {
        expect((ids[i] ?? "") > (ids[i - 1] ?? "")).toBe(true);
      }
      expect(new Set(ids).size).toBe(ids.length);
    },
  );

  it("can be built for a given time, for tests and backfills", () => {
    const at = new Date("2026-12-14T12:00:00.000Z");
    expect(uuidV7Time(uuidV7(at)).toISOString()).toBe(at.toISOString());
  });
});

describe("isUuidV7", () => {
  it("accepts v7 and rejects other versions and shapes", () => {
    expect(isUuidV7(uuidV7())).toBe(true);
    expect(isUuidV7("3f2504e0-4f89-41d3-9a0c-0305e82c3301")).toBe(false); // v4
    expect(isUuidV7("0190B5C4-0000-7000-8000-000000000000")).toBe(false); // upper case
    expect(isUuidV7("0190b5c4-0000-7000-c000-000000000000")).toBe(false); // wrong variant
    expect(isUuidV7("not-a-uuid")).toBe(false);
  });

  it("property: every v4 UUID is rejected", () => {
    fc.assert(
      fc.property(fc.uuid({ version: 4 }), (id) => {
        expect(isUuidV7(id)).toBe(false);
      }),
    );
  });
});
