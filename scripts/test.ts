// npm test: every project's tests, one project after the other.
//
// In one Vitest run, every project starts its Postgres and Kafka containers at
// the same moment: more than a four-core machine can take, so that tests time
// out which have nothing wrong with them. CI has the cores, and runs them at once.
//
//   npm test                          everything; goes on after a failure
//   npm test -- --project ledger-svc  anything after -- goes to one Vitest run
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { styleText } from "node:util";
import { testProjects } from "./lib/test-projects.ts";

const root = join(import.meta.dirname, "..");
const vitest = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

const run = (args: string[]): number => {
  const { status } = spawnSync(process.execPath, [vitest, "run", "--maxWorkers=2", ...args], {
    cwd: root,
    stdio: "inherit",
  });
  return status ?? 1;
};

const args = process.argv.slice(2);
if (args.length > 0) {
  process.exitCode = run(args);
} else {
  const projects = testProjects(root);
  const failed = projects.filter((project) => {
    process.stdout.write(`\n${styleText("bold", project)}\n`);
    return run(["--project", project]) !== 0;
  });
  process.stdout.write(
    failed.length === 0
      ? `\nAll ${String(projects.length)} projects passed.\n`
      : `\n${styleText("red", "Failed")}: ${failed.join(", ")}\n`,
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}
