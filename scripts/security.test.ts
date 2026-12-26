// PLAN 5.5: what the threat model and the ASVS checklist rest on stays true.
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const threatModel = read("docs/threat-model.md");
const asvs = read("docs/asvs.md");

describe("the threat model", () => {
  it("has a section for every service", () => {
    const services = globSync("services/*/package.json", { cwd: root }).map((path) =>
      dirname(path).replace("services/", ""),
    );
    expect(services.length).toBeGreaterThan(10);
    for (const service of services) expect(threatModel).toContain(`### \`${service}\``);
  });

  it("names tests that exist", () => {
    // As written in the document: `path/to.test.ts`: "the test's name"
    const cited = [...threatModel.matchAll(/`([\w./-]+\.test\.ts)`: "([^"]+)"/g)];
    expect(cited.length).toBeGreaterThan(10);
    for (const [, path = "", name = ""] of cited) {
      expect(read(path), `${path}: ${name}`).toContain(`"${name}"`);
    }
  });

  it("leaves no high finding open without a reason", () => {
    const rows = threatModel.split("\n").filter((line) => /^\| S\d+ /.test(line));
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) {
      const [, id = "", , severity = "", status = "", why = ""] = row
        .split("|")
        .map((cell) => cell.trim());
      expect(severity, id).toMatch(/^(High|Medium|Low)$/);
      expect(status, id).toMatch(/^(Fixed|Open|Accepted)$/);
      expect(why.length, `${id} says why`).toBeGreaterThan(30);
    }
  });

  it.each([
    ["docs/threat-model.md", threatModel],
    ["docs/asvs.md", asvs],
  ])("%s links only to files that exist", (path, text) => {
    for (const [, target = ""] of text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      expect(existsSync(join(root, dirname(path), target)), target).toBe(true);
    }
  });
});

it("no server follows a redirect: it could take our credentials to another host", () => {
  const files = globSync(["services/*/src/**/*.ts", "packages/*/src/**/*.ts"], { cwd: root });
  const missing = files
    .filter((path) => !path.startsWith("packages/test-utils/"))
    .flatMap((path) =>
      read(path)
        .split(/\bawait fetch\((?!source, )/)
        .slice(1)
        .filter((call) => !/redirect: "(error|manual)"/.test(call.slice(0, 1500)))
        .map(() => path),
    );
  expect(missing).toEqual([]);
});
