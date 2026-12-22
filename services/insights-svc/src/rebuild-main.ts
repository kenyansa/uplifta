// `npm run rebuild -w @uplifta/insights-svc`: empties the read models so that
// the next start builds them again from every topic (ADR-0014). Stop the
// service first, or it goes on reading as the old consumer group.
import { createPool, migrate } from "@uplifta/db";
import { serviceConfig } from "@uplifta/service";
import { rebuild } from "./rebuild.ts";
import { migrationSets } from "./server.ts";

const config = serviceConfig({ service: "insights-svc", port: 4010 });
await migrate({ url: config.databaseUrl, sets: migrationSets });
const pool = createPool({ url: config.databaseUrl, applicationName: "insights-svc-rebuild" });
try {
  const consumer = await rebuild(pool);
  process.stdout.write(
    `Insights' read models are empty. Start insights-svc: it reads every topic again as ${consumer}.\n`,
  );
} finally {
  await pool.end();
}
