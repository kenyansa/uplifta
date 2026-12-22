// npm run tunnel [-- <port>]
//
// Gives the local api-gateway a public HTTPS address, so sandboxes can send
// callbacks to it, and writes the address to .env. It is a Cloudflare quick
// tunnel: no account, and a new address every time. PayPal is told the new
// address, if its keys are there. While the tunnel runs, anyone
// with the address can reach that port, so stop it (Ctrl+C) when done.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv, setEnvValue } from "./lib/local-env.ts";
import { registerPayPalWebhook } from "./lib/paypal-webhook.ts";
import { isPublished, tunnelUrl } from "./lib/tunnel.ts";
import { callbackPaths } from "../services/notify-svc/src/callback-secret.ts";

const IMAGE = "cloudflare/cloudflared:2026.12.0";
const VARIABLE = "PUBLIC_CALLBACK_BASE_URL";
const GATEWAY_PORT = 4000;

const envFile = join(import.meta.dirname, "..", ".env");
const port = Number(process.argv[2] ?? GATEWAY_PORT);

function save(value: string, variable = VARIABLE): void {
  writeFileSync(envFile, setEnvValue(readFileSync(envFile, "utf8"), variable, value));
}

const PUBLISHED_WITHIN_S = 120;

async function tellPayPal(url: string): Promise<void> {
  for (let waited = 0; !(await isPublished(url, fetch)); waited += 5) {
    if (waited >= PUBLISHED_WITHIN_S) {
      process.stderr.write(
        "Cloudflare has not published this address, so nobody can reach it.\n" +
          "Stop the tunnel and try again later. Payments still settle: we ask PayPal ourselves.\n",
      );
      return;
    }
    await sleep(5000);
  }
  const env = parseEnv(readFileSync(envFile, "utf8"));
  const clientId = env.get("PAYPAL_CLIENT_ID") ?? "";
  const clientSecret = env.get("PAYPAL_CLIENT_SECRET") ?? "";
  if (clientId === "" || clientSecret === "" || port !== GATEWAY_PORT) return;
  for (let attempt = 1; ; attempt++) {
    try {
      const id = await registerPayPalWebhook(url, { clientId, clientSecret }, (to, init) =>
        fetch(to, { ...init, signal: AbortSignal.timeout(20_000) }),
      );
      const isNew = env.get("PAYPAL_WEBHOOK_ID") !== id;
      if (isNew) save(id, "PAYPAL_WEBHOOK_ID");
      process.stdout.write(
        `PayPal sends its webhooks there now.${isNew ? " Restart donation-svc: PAYPAL_WEBHOOK_ID is new." : ""}\n`,
      );
      return;
    } catch (error) {
      if (attempt === 5) {
        const why = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Could not tell PayPal the new address: ${why}\n`);
        return;
      }
      await sleep(attempt * 3000);
    }
  }
}

/** Its dashboard has to be told by hand (docs/sandboxes.md). The addresses hold a secret. */
function showAfricasTalking(url: string): void {
  const secret = parseEnv(readFileSync(envFile, "utf8")).get("BENEFICIARY_CALLBACK_SECRET") ?? "";
  if (secret === "") return;
  const paths = callbackPaths(secret);
  process.stdout.write(
    "For Africa's Talking's dashboard (keep them to yourself: they are the only proof):\n" +
      `  USSD callback:    ${url}${paths.ussd}\n` +
      `  Incoming SMS:     ${url}${paths.sms}\n`,
  );
}

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  process.stderr.write("usage: npm run tunnel [-- <port>]\n");
  process.exitCode = 1;
} else if (!existsSync(envFile)) {
  process.stderr.write("No .env yet: run `npm run infra:up` first.\n");
  process.exitCode = 1;
} else {
  const container = `uplifta-tunnel-${String(process.pid)}`;
  const target = `http://host.docker.internal:${String(port)}`;
  const args = [
    "run",
    "--rm",
    "--name",
    container,
    "--add-host",
    "host.docker.internal:host-gateway",
  ];
  const tunnel = spawn("docker", [...args, IMAGE, "tunnel", "--no-autoupdate", "--url", target], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: true, // so Ctrl+C reaches us first, and we stop it cleanly
  });
  let url: string | undefined;
  const recent: string[] = [];

  createInterface({ input: tunnel.stderr }).on("line", (line) => {
    recent.push(line);
    if (recent.length > 15) recent.shift();
    if (url !== undefined) return;
    url = tunnelUrl(line);
    if (url === undefined) return;
    save(url);
    process.stdout.write(
      `${url} -> localhost:${String(port)}\n` +
        `Saved as ${VARIABLE} in .env. Restart services to pick it up. Ctrl+C to stop.\n`,
    );
    void tellPayPal(url);
    if (port === GATEWAY_PORT) showAfricasTalking(url);
  });

  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stopping = true;
      spawn("docker", ["stop", "--time", "3", container], { stdio: "ignore" });
    });
  }
  tunnel.on("error", () => {
    process.stderr.write("Could not run docker. Is Docker running?\n");
    process.exitCode = 1;
  });
  tunnel.on("close", () => {
    // The address is dead now; leave no stale one behind, nor touch a newer one.
    if (url !== undefined && parseEnv(readFileSync(envFile, "utf8")).get(VARIABLE) === url)
      save("");
    if (stopping) {
      process.stdout.write("Tunnel closed.\n");
    } else {
      process.stderr.write(`The tunnel stopped by itself:\n${recent.join("\n")}\n`);
      process.exitCode = 1;
    }
  });
}
