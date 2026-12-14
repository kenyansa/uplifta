// PLAN 0.4: "convert never uses floats". Together with the property tests
// that check exact results beyond 2^53, this scan keeps float APIs out of the
// package's source entirely.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = join(import.meta.dirname, "..", "src");
const sources = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));

const forbidden: [RegExp, string][] = [
  [/\bparseFloat\b/, "parseFloat"],
  [/\bparseInt\b/, "parseInt"],
  [/\bNumber\s*\(/, "Number()"],
  [/\bNumber\.(?!isSafeInteger\b)\w+/, "Number.* helpers"],
  [/\bMath\./, "Math.*"],
  [/\.toFixed\s*\(/, "toFixed"],
  [/\.toPrecision\s*\(/, "toPrecision"],
  [/(?<![\w."'])\d+\.\d+(?![\w."'])/, "a decimal literal"],
  [/\bas\s+number\b/, "a cast to number"],
];

/** Drops comments and string literals so documentation can mention what code may not use. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

describe("no floating point in packages/money", () => {
  it("has source files to check", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  for (const file of sources) {
    it(`${file} uses no float APIs`, () => {
      const code = codeOnly(readFileSync(join(srcDir, file), "utf8"));
      const found = forbidden.filter(([pattern]) => pattern.test(code)).map(([, name]) => name);
      expect(found, `${file} uses ${found.join(", ")}`).toEqual([]);
    });
  }
});
