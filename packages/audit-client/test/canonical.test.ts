import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "../src/index.ts";

describe("canonicalJson", () => {
  it("sorts keys at every depth, keeps array order, and adds no spaces", () => {
    expect(canonicalJson({ b: [2, { d: null, c: true }], a: "x" })).toBe(
      '{"a":"x","b":[2,{"c":true,"d":null}]}',
    );
  });

  it("writes amounts and dates as strings, and leaves out undefined fields", () => {
    const at = new Date("2026-12-15T01:02:03.004Z");
    expect(canonicalJson({ amount: 2n ** 63n, at, none: undefined })).toBe(
      '{"amount":"9223372036854775808","at":"2026-12-15T01:02:03.004Z"}',
    );
  });

  it.each([[0.1], [Number.NaN], [2 ** 53], [undefined], [() => 1], [new Map()], [[undefined]]])(
    "refuses %s, which has no one exact form",
    (value) => {
      expect(() => canonicalJson(value)).toThrow(TypeError);
    },
  );

  it("is the same JSON, and the same for any key order", () => {
    const json = fc.jsonValue().filter((v) => {
      try {
        canonicalJson(v);
        return true;
      } catch {
        return false; // fractions
      }
    });
    fc.assert(
      fc.property(fc.dictionary(fc.string(), json), (record) => {
        const reversed = Object.fromEntries(Object.entries(record).reverse());
        expect(canonicalJson(reversed)).toBe(canonicalJson(record));
        expect(JSON.parse(canonicalJson(record))).toEqual(JSON.parse(JSON.stringify(record)));
      }),
    );
  });
});

it("sha256Hex matches a known digest", () => {
  expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
