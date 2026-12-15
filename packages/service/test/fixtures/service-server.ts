import { setTimeout as sleep } from "node:timers/promises";
import { createPool } from "@uplifta/db";
import { z } from "zod";
import { createApp, runService } from "../../src/index.ts";
import type { Telemetry } from "../../src/telemetry.ts";

const { PG_URL = "", MODE = "" } = process.env;

export async function start(telemetry: Telemetry): Promise<void> {
  await runService({
    service: "fixture-svc",
    host: "127.0.0.1",
    port: 0,
    telemetry,
    shutdownTimeoutMs: 1500,
    start: async ({ logger, onShutdown }) => {
      const pool = createPool({ url: PG_URL, applicationName: "fixture-svc" });
      onShutdown("postgres", () => pool.end());
      onShutdown("worker", () => (MODE === "hang" ? new Promise(() => undefined) : undefined));
      if (MODE === "fail-start") throw new Error("migration failed");
      await pool.query("SELECT 1"); // outside any request: must not create a trace
      const app = createApp({ service: "fixture-svc", version: "1", logger, checks: {} });
      const config = { access: "public" } as const;
      const response = { 200: z.object({ n: z.number() }) };
      app.get("/query/:id", { config, schema: { response } }, async () => {
        const { rows } = await pool.query<{ n: number }>("SELECT 41 + $1::int AS n", [1]);
        return { n: rows[0]?.n ?? 0 };
      });
      app.get("/slow", { config, schema: { response } }, async () => {
        await sleep(600);
        return { n: 1 };
      });
      app.get("/crash", { config, schema: { response } }, () => {
        setImmediate(() => {
          throw new Error("bug outside a request");
        });
        return { n: 0 };
      });
      return app;
    },
  });
}
