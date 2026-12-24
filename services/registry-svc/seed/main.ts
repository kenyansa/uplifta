// npm run seed:demo, with `npm run infra:up` and `npm run dev` running.
import { createPool, migrate } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { serviceConfig, serviceTokens } from "@uplifta/service";
import { httpLedger } from "../src/ledger.ts";
import { migrationSets } from "../src/server.ts";
import { httpVault } from "../src/vault.ts";
import { seedRegistry, seedVillages, type SeedDependencies } from "./seed.ts";

if (process.env["NODE_ENV"] === "production") {
  throw new Error("The demo's people are approved without any check: never in production.");
}
const config = serviceConfig({ service: "registry-svc", port: 0 });
const tokens = serviceTokens("registry-svc");
const pool = createPool({ url: config.databaseUrl, applicationName: "seed-demo" });
try {
  await migrate({ url: config.databaseUrl, sets: migrationSets });
  const stores: SeedDependencies = {
    pool,
    vault: httpVault({
      baseUrl: "http://127.0.0.1:4006",
      token: () => tokens.for("vault-svc"),
      // A busy laptop answers late, and nobody waits for this one.
      timeoutMs: 60_000,
    }),
    ledger: httpLedger({
      baseUrl: "http://127.0.0.1:4002",
      token: () => tokens.for("ledger-svc"),
    }),
    keepPerson: async (person, country) => {
      const response = await fetch("http://127.0.0.1:4011/people", {
        method: "POST",
        headers: {
          authorization: `Bearer ${await tokens.for("rail-simulator")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          country,
          national_id: person.nationalId,
          full_name: person.fullName,
          date_of_birth: person.dateOfBirth,
          numbers: [{ number: person.phone }],
        }),
      });
      if (!response.ok) throw new Error(`rail-simulator answered ${String(response.status)}`);
    },
    logger: createLogger({ service: "seed-demo" }),
  };
  const added = await seedRegistry(stores);
  const counted = await seedVillages(stores);
  const { rows } = await pool.query<{ name: string; approved: number; ready: boolean }>(
    `SELECT p.name, p.accounts_opened_at IS NOT NULL AS ready,
            (count(b.id) FILTER (WHERE b.status = 'approved'))::integer AS approved
       FROM programmes p LEFT JOIN beneficiaries b ON b.programme_id = p.id
      GROUP BY p.id ORDER BY p.created_at`,
  );
  process.stdout.write(
    `Added ${String(added)} beneficiaries, and counted ${String(counted)} households.\n`,
  );
  for (const { name, approved, ready } of rows) {
    process.stdout.write(
      `  ${name}: ${String(approved)} approved${ready ? "" : " (the ledger has not opened its accounts yet)"}\n`,
    );
  }
} catch (error) {
  const { code } = ((error as Error).cause ?? {}) as { code?: unknown };
  if (code !== "ECONNREFUSED") throw error;
  process.stderr.write(
    "A service does not answer. Are `npm run infra:up` and `npm run dev` running?\n",
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
