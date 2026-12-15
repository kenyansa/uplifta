// npm run sandbox:check
//
// Calls each provider's sandbox with the keys in .env and reports which are
// ready. Providers that are not stay on the rail simulator. Exits 1 if a key
// that is set was refused.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { styleText } from "node:util";
import { parseEnv } from "./lib/local-env.ts";
import { SANDBOXES, checkSandbox, type Status } from "./lib/sandboxes.ts";

const COLOURS = {
  ok: "green",
  "pending approval": "yellow",
  failed: "red",
  "not set up": "dim",
} as const satisfies Record<Status, string>;

const envFile = join(import.meta.dirname, "..", ".env");
const env = parseEnv(existsSync(envFile) ? readFileSync(envFile, "utf8") : "");
const results = await Promise.all(
  SANDBOXES.map((sandbox) => checkSandbox(sandbox, env, (url, init) => fetch(url, init))),
);

for (const { name, status, detail } of results) {
  const label = styleText(COLOURS[status], status.padEnd(17));
  process.stdout.write(`${label} ${name.padEnd(26)} ${detail}\n`);
}
const ready = results.filter((r) => r.status === "ok").length;
process.stdout.write(
  `\n${String(ready)} of ${String(results.length)} ready. Set-up steps: docs/sandboxes.md\n`,
);
if (results.some((r) => r.status === "failed")) process.exitCode = 1;
