// Writes the JSON Schema of every registered event version.
//
//   node scripts/schemas.ts write <dir>    every schema, overwriting (the build: dist/schemas)
//   node scripts/schemas.ts publish <dir>  new versions only; refuses to change a published one
//
// Run with --conditions=@uplifta/source so it reads the TypeScript source.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { events, renderSchema, schemaFileName } from "../src/index.ts";

const [mode, dirArg] = process.argv.slice(2);
if ((mode !== "write" && mode !== "publish") || dirArg === undefined) {
  process.stderr.write("usage: schemas.ts write|publish <dir>\n");
  process.exit(2);
}
const dir = resolve(dirArg);
mkdirSync(dir, { recursive: true });

let written = 0;
const frozen: string[] = [];
for (const definition of events.definitions) {
  const file = join(dir, schemaFileName(definition));
  const text = renderSchema(definition);
  if (mode === "publish" && existsSync(file)) {
    if (readFileSync(file, "utf8") !== text) frozen.push(schemaFileName(definition));
    continue;
  }
  writeFileSync(file, text);
  written += 1;
}

process.stdout.write(`${String(written)} schema(s) written to ${dir}\n`);
if (frozen.length > 0) {
  process.stderr.write(
    `Published versions are frozen; these changed and were not written:\n  ${frozen.join("\n  ")}\n` +
      "Add a new version of the event instead (see packages/contracts/README.md).\n",
  );
  process.exit(1);
}
