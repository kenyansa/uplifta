// The real process, with its own settings and tracing.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createTestAuth } from "@uplifta/auth/testing";
import { createTestDatabase } from "@uplifta/test-utils";
import { expect, inject, it } from "vitest";
import { startUpstream } from "./helpers.ts";

it("checks a user, passes them on in a trace of its own, and stops cleanly", async () => {
  const auth = await createTestAuth();
  const keys = await auth.serveKeys();
  const upstream = await startUpstream(auth, "ledger-svc");
  const service = spawn(
    process.execPath,
    ["--conditions=@uplifta/source", fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    {
      env: {
        PATH: process.env["PATH"],
        PORT: "0",
        DATABASE_URL: await createTestDatabase(inject("pgUrl"), "api_gateway"),
        REDIS_URL: inject("redisUrl"),
        ...keys.env,
        SERVICE_PRIVATE_KEY_API_GATEWAY: auth.privateKeyOf("api-gateway"),
        LEDGER_SVC_URL: upstream.url,
        // Nothing listens here: telemetry must not be needed to run.
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  try {
    const address = await new Promise<string>((resolve, reject) => {
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const found = /"url":"(http:[^"]+)"/.exec(output)?.[1];
        if (found !== undefined) resolve(found);
      };
      service.stdout.on("data", read);
      service.stderr.on("data", read);
      service.once("exit", () => {
        reject(new Error(`the service stopped early:\n${output}`));
      });
    });

    const chosen = "deadbeefdeadbeefdeadbeefdeadbeef";
    const request = async (token: string) =>
      fetch(`${address}/api/ledger/fx-rates/latest?from=USD&to=KES`, {
        headers: {
          authorization: `Bearer ${token}`,
          traceparent: `00-${chosen}-00f067aa0ba902b7-01`,
        },
      });
    const response = await request(await auth.userToken({ id: "u1", roles: ["auditor"] }));
    expect(response.status, output).toBe(200);
    const [seen] = upstream.received;
    expect(seen).toMatchObject({
      url: "/fx-rates/latest?from=USD&to=KES",
      caller: { type: "user", id: "u1", roles: ["auditor"] },
    });
    // The trace goes on to the service, under an id the caller did not choose.
    expect(seen?.headers["traceparent"]).toMatch(/^00-[0-9a-f]{32}-/);
    expect(seen?.headers["traceparent"]).not.toContain(chosen);

    const refused = await request("nonsense");
    expect(refused.status).toBe(401);
    const { trace_id } = (await refused.json()) as { trace_id: string };
    expect(trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(trace_id).not.toBe(chosen);
    expect(output).not.toContain(chosen);

    service.kill("SIGTERM");
    const [code] = (await once(service, "exit")) as [number | null];
    expect(code, output).toBe(0);
  } finally {
    service.kill("SIGKILL");
    upstream.close();
    keys.close();
  }
});
