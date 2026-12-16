import { globSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { testProjects } from "./lib/test-projects.ts";

const root = join(import.meta.dirname, "..");

it("`npm test` runs every project, by the name Vitest knows it by", () => {
  const configs = globSync("{packages,services,apps}/*/vitest.config.ts", { cwd: root });
  expect(configs.length).toBeGreaterThan(15);
  for (const config of configs) {
    const folder = basename(dirname(config));
    expect(readFileSync(join(root, config), "utf8"), config).toContain(`name: "${folder}"`);
  }
  const folders = configs.map((config) => basename(dirname(config)));
  expect(testProjects(root).sort()).toEqual(["repo", ...folders].sort());
});
