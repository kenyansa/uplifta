import { expect, it } from "vitest";
import { createSealer, sealerFrom } from "../src/sealer.ts";

const key = "k".repeat(32);

it("opens what it sealed, and shows neither the value nor that two are equal", () => {
  const sealer = createSealer(key, "email");
  const [a, b] = [sealer.seal("ana@example.org"), sealer.seal("ana@example.org")];
  expect(a).not.toBe(b);
  expect(Buffer.from(a, "base64url").toString("latin1")).not.toContain("ana");
  expect([sealer.open(a), sealer.open(b)]).toEqual(["ana@example.org", "ana@example.org"]);
  expect(sealer.index("ana@example.org")).toBe(sealer.index("ana@example.org"));
  expect(sealer.index("ana@example.org")).not.toBe(sealer.index("bob@example.org"));
});

it("refuses what was changed, or sealed with another key or purpose", () => {
  const sealed = createSealer(key, "email").seal("ana@example.org");
  const changed = Buffer.from(sealed, "base64url");
  changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
  expect(() => createSealer(key, "email").open(changed.toString("base64url"))).toThrow();
  expect(() => createSealer("x".repeat(32), "email").open(sealed)).toThrow();
  expect(() => createSealer(key, "phone").open(sealed)).toThrow();
  expect(createSealer(key, "phone").index("a")).not.toBe(createSealer(key, "email").index("a"));
});

it("needs a real key", () => {
  expect(() => createSealer("short", "email")).toThrow(/32 characters/);
  expect(() => sealerFrom("SOME_KEY", "email", {})).toThrow(/SOME_KEY/);
});
