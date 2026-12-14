// PLAN 0.2: every ADR has context, decision, consequences and alternatives,
// and is listed in the index.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const adrDir = join(import.meta.dirname, "..", "docs", "adr");
const adrFiles = readdirSync(adrDir).filter((name) => /^\d{4}-[a-z0-9-]+\.md$/.test(name));
const index = readFileSync(join(adrDir, "README.md"), "utf8");

const requiredSections = [
  "## Context",
  "## Decision",
  "## Consequences",
  "## Alternatives considered",
];

describe("architecture decision records", () => {
  it("are numbered without gaps or duplicates", () => {
    const numbers = adrFiles.map((name) => Number(name.slice(0, 4))).sort((a, b) => a - b);
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  });

  for (const file of adrFiles) {
    describe(file, () => {
      const text = readFileSync(join(adrDir, file), "utf8");
      const lines = text.split("\n");
      const number = file.slice(0, 4);

      it("has a title matching its number", () => {
        expect(lines[0]).toMatch(new RegExp(`^# ADR-${number}: \\S`));
      });

      it("has a status and date", () => {
        expect(text).toMatch(/^- \*\*Status:\*\* (Proposed|Accepted|Superseded by ADR-\d{4})$/m);
        expect(text).toMatch(/^- \*\*Date:\*\* \d{4}-\d{2}-\d{2}$/m);
      });

      it.each(requiredSections)("has a non-empty '%s' section", (heading) => {
        const start = lines.indexOf(heading);
        expect(start, `missing ${heading}`).toBeGreaterThan(0);
        const rest = lines.slice(start + 1);
        const end = rest.findIndex((line) => line.startsWith("## "));
        const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
        expect(body.length, `${heading} is empty`).toBeGreaterThan(0);
      });

      it("is listed in the index", () => {
        expect(index).toContain(`(${file})`);
      });
    });
  }
});
