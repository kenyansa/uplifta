import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createTestAuth } from "@uplifta/auth/testing";
import { createPool, migrate } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { simulatedAirtelCallback } from "@uplifta/rails";
import { startRounds } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { inject } from "vitest";
import { buildApp } from "../src/app.ts";
import { migrationSets } from "../src/server.ts";

export const SECRET = "rail-simulator-test-secret-0123456789";

export interface Received {
  method: string;
  path: string;
  body: string;
}

/** The whole simulator, listening, and somebody who receives its callbacks. */
export async function startSimulator() {
  const auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "rail_simulator");
  await migrate({ url, sets: migrationSets });
  const pool = createPool({ url, applicationName: "rail-simulator-test", max: 20 });
  const lines: string[] = [];
  const logger = createLogger({
    service: "rail-simulator",
    destination: { write: (line: string) => lines.push(line) },
  });

  const received: Received[] = [];
  const receiver = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      received.push({
        method: request.method ?? "",
        path: request.url ?? "",
        body: Buffer.concat(parts).toString("utf8"),
      });
      response.end("{}");
    });
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const origin = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}`;
  const callbackBaseUrl = `${origin}/rail-callbacks`;

  const { app, simulator } = buildApp({
    version: "test",
    logger,
    pool,
    authenticate: auth.authenticatorOf("rail-simulator"),
    secret: SECRET,
    callbackOrigin: origin,
    airtelCallback: (rail) => simulatedAirtelCallback(rail, callbackBaseUrl, SECRET),
  });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const rounds = startRounds(20, () => simulator.callBack());

  return {
    auth,
    pool,
    app,
    simulator,
    lines,
    received,
    baseUrl,
    callbackBaseUrl,
    async stop() {
      await rounds.stop();
      await app.close();
      receiver.close();
      await pool.end();
    },
  };
}
