// Runs on the AWS demo's instance (infra/aws/demo/stack/start.sh). Takes in two
// lists of parameters and puts them in the .env file. Prints no value.
import { readFileSync, writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { settingsFrom } from "./lib/aws-demo.ts";
import { setEnvValue } from "./lib/local-env.ts";

const [file = "", chain = ""] = process.argv.slice(2);
if (file === "" || chain === "") throw new Error("Usage: aws-settings.ts <.env> <chain>");

// `aws` prints each list over several lines, one after the other.
const lists = (await text(process.stdin)).trim().split(/\n(?=\[)/);
const parameters = lists.flatMap((list) => JSON.parse(list) as [string, string][]);
let env = readFileSync(file, "utf8");
for (const [name, value] of Object.entries(settingsFrom(parameters, chain))) {
  env = setEnvValue(env, name, value);
}
writeFileSync(file, env, { mode: 0o600 });
