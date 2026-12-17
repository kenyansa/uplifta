// npm run mtn:user
//
// Makes the API user that payouts in MTN's sandbox need, and writes it to .env.
// One that still works is kept: MTN shows a payment only to the user that made it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv, setEnvValue } from "./lib/local-env.ts";
import { Rejected, renewMtnUser } from "./lib/sandboxes.ts";

const SUBSCRIPTION = "MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY";
const envFile = join(import.meta.dirname, "..", ".env");
const env = parseEnv(existsSync(envFile) ? readFileSync(envFile, "utf8") : "");
const get = (name: string) => env.get(name) ?? "";

if (get(SUBSCRIPTION) === "") {
  process.stderr.write(`Set ${SUBSCRIPTION} in .env first: docs/sandboxes.md says how.\n`);
  process.exitCode = 1;
} else {
  try {
    const current = { user: get("MTN_MOMO_API_USER"), key: get("MTN_MOMO_API_KEY") };
    const made = await renewMtnUser(get(SUBSCRIPTION), current, (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }),
    );
    if (made !== undefined) {
      const text = setEnvValue(readFileSync(envFile, "utf8"), "MTN_MOMO_API_USER", made.user);
      writeFileSync(envFile, setEnvValue(text, "MTN_MOMO_API_KEY", made.key));
    }
    process.stdout.write(
      made === undefined
        ? "The API user in .env works, so it stays.\n"
        : "Made an API user and saved it in .env. Restart payout-svc to use it.\n",
    );
  } catch (error) {
    // Not what MTN answered: it may quote the keys.
    const why = error instanceof Rejected ? `HTTP ${String(error.status)}` : "no usable answer";
    process.stderr.write(`MTN made no API user (${why}). .env is as it was.\n`);
    process.exitCode = 1;
  }
}
