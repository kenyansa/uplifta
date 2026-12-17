// Part of npm run seed:demo. The ledger has to have been started once.
import { createPool } from "@uplifta/db";
import { serviceConfig } from "@uplifta/service";
import { seedFloats } from "./floats.ts";

if (process.env["NODE_ENV"] === "production") {
  throw new Error("The demo's money is made up: never in production.");
}
const { databaseUrl } = serviceConfig({ service: "ledger-svc", port: 0, separateOwner: true });
const pool = createPool({ url: databaseUrl, applicationName: "seed-demo" });
try {
  process.stdout.write(`Filled the float of ${String(await seedFloats(pool))} rails.\n`);
} finally {
  await pool.end();
}
