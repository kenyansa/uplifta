// npm run tunnel [-- <port>]
//
// Gives the local api-gateway a public HTTPS address, so sandboxes can send
// callbacks to it, and writes the address to .env. It is a Cloudflare quick
// tunnel: no account, and a new address every time. While it runs, anyone
// with the address can reach that port, so stop it (Ctrl+C) when done.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv, setEnvValue } from "./lib/local-env.ts";
import { tunnelUrl } from "./lib/tunnel.ts";

const IMAGE = "cloudflare/cloudflared:2026.12.0";
const VARIABLE = "PUBLIC_CALLBACK_BASE_URL";
const GATEWAY_PORT = 4000;

const envFile = join(import.meta.dirname, "..", ".env");
const port = Number(process.argv[2] ?? GATEWAY_PORT);

function save(value: string): void {
  writeFileSync(envFile, setEnvValue(readFileSync(envFile, "utf8"), VARIABLE, value));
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
