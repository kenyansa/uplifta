// Part of npm run seed:demo, after the programmes: the ledger allocates each
// gift for a programme by itself.
import { createPool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { sealerFrom, serviceConfig, serviceTokens } from "@uplifta/service";
import { seedId } from "../../registry-svc/seed/people.ts";
import { httpRisk } from "../src/risk.ts";
import { seedGifts } from "./gifts.ts";

if (process.env["NODE_ENV"] === "production") {
  throw new Error("The demo's gifts are made up: never in production.");
}
const { databaseUrl } = serviceConfig({ service: "donation-svc", port: 0 });
const tokens = serviceTokens("donation-svc");
const pool = createPool({ url: databaseUrl, applicationName: "seed-demo" });
const unused = () => Promise.reject(new Error("the seed refunds nothing"));
try {
  const engine = {
    pool,
    logger: createLogger({ service: "seed-demo" }),
    ledger: { disbursementOf: unused, holdRefund: unused },
    risk: httpRisk({
      baseUrl: "http://127.0.0.1:4003",
      token: () => tokens.for("risk-svc"),
      timeoutMs: 60_000,
    }),
    sealer: sealerFrom("DONATION_SEALING_KEY", "receipt-email"),
    fingerprints: sealerFrom("DONATION_SEALING_KEY", "fingerprint"),
    refundWindowHours: 0,
  };
  const added = await seedGifts(engine, {
    KE: seedId("programme:siaya"),
    MW: seedId("programme:malawi-emergency"),
  });
  process.stdout.write(`Added ${String(added)} gifts.\n`);
} finally {
  await pool.end();
}
