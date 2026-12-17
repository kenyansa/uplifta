// A public https address for sandboxes to call back, for as long as a test runs.
// A Cloudflare quick tunnel, as `npm run tunnel`, but it leaves .env alone.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const IMAGE = "cloudflare/cloudflared:2026.12.0";
const ADDRESS = /https:\/\/(?!api\.)([a-z0-9-]+\.trycloudflare\.com)/;

export interface PublicCallback {
  path: string;
  body: string;
}

export interface PublicCallbacks {
  url: string;
  received: PublicCallback[];
  /** The first one that fits, from `from` on, waiting for it if need be. */
  next(fits: (callback: PublicCallback) => boolean, from?: number): Promise<PublicCallback>;
  stop(): Promise<void>;
}

/** Asked over https: this machine's resolver would remember a "no". */
async function isPublished(host: string): Promise<boolean> {
  const answer = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, {
    headers: { accept: "application/dns-json" },
  }).then(
    (response) => response.json() as Promise<{ Answer?: unknown[] }>,
    () => ({ Answer: [] }),
  );
  return (answer.Answer ?? []).length > 0;
}

export async function startPublicCallbacks(): Promise<PublicCallbacks> {
  const received: PublicCallback[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ path: request.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      response
        .writeHead(200, { "content-type": "application/json" })
        .end('{"ResultCode":0,"ResultDesc":"Accepted"}');
    });
  }).listen(0, "0.0.0.0"); // The tunnel's container is not on 127.0.0.1.
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  const name = `uplifta-test-tunnel-${randomUUID().slice(0, 8)}`;
  const target = `http://host.docker.internal:${String(port)}`;
  const tunnel = spawn(
    "docker",
    [
      ...["run", "--rm", "--name", name, "--add-host", "host.docker.internal:host-gateway"],
      ...[IMAGE, "tunnel", "--no-autoupdate", "--url", target],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const stop = async () => {
    await once(spawn("docker", ["stop", "--time", "3", name], { stdio: "ignore" }), "close");
    server.closeAllConnections();
    server.close();
  };
  let host: string | undefined;
  createInterface({ input: tunnel.stderr }).on("line", (line) => {
    host ??= ADDRESS.exec(line)?.[1];
  });
  for (let waited = 0; host === undefined || !(await isPublished(host)); waited += 3) {
    if (waited > 120) {
      await stop();
      throw new Error("Cloudflare gave no public address. Is Docker running? Try again later.");
    }
    await sleep(3000);
  }
  return {
    url: `https://${host}`,
    received,
    async next(fits, from = 0) {
      for (let waited = 0; waited < 180; waited++) {
        const found = received.slice(from).find(fits);
        if (found !== undefined) return found;
        await sleep(1000);
      }
      throw new Error("the callback did not come within three minutes");
    },
    stop,
  };
}
