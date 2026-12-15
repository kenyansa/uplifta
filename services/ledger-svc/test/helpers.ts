import { createTestAuth, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money, type CurrencyCode } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createOwnedTestDatabase } from "@uplifta/test-utils";
import { buildApp } from "../src/app.ts";
import { LEDGER } from "../src/audit.ts";
import { CHART, openAccounts } from "../src/chart.ts";
import { seededRates, snapshotRates } from "../src/fx.ts";
import type { Line } from "../src/posting.ts";
import { migrationSets } from "../src/server.ts";

export interface TestLedger {
  /** Connected as the service, with its real privileges. */
  pool: Pool;
  owner: Pool;
  app: App;
  auth: TestAuth;
  close(): Promise<void>;
}

/** A migrated, seeded ledger in a database of its own. */
export async function startLedger(adminUrl: string, max = 10): Promise<TestLedger> {
  const { url, ownerUrl } = await createOwnedTestDatabase(adminUrl, "ledger_svc");
  await migrate({ url: ownerUrl, sets: migrationSets });
  const pool = createPool({ url, applicationName: "ledger-test", max });
  const owner = createPool({ url: ownerUrl, applicationName: "ledger-test-owner", max: 2 });
  await openAccounts(pool, CHART, LEDGER);
  await snapshotRates(pool, seededRates);
  const logger = createLogger({ service: "ledger-svc", level: "silent" });
  const auth = await createTestAuth();
  const authenticate = auth.authenticatorOf("ledger-svc");
  const app = buildApp({ version: "test", logger, pool, authenticate });
  return {
    pool,
    owner,
    app,
    auth,
    close: async () => {
      await app.close();
      await pool.end();
      await owner.end();
    },
  };
}

export const debit = (account: string, amount: bigint, currency: CurrencyCode): Line => ({
  account,
  side: "debit",
  amount: money(amount, currency),
});
export const credit = (account: string, amount: bigint, currency: CurrencyCode): Line => ({
  ...debit(account, amount, currency),
  side: "credit",
});

/** A posting for a source of its own. */
export const posting = (lines: Line[], fxRateId: string | null = null) => ({
  sourceType: "test",
  sourceId: uuidV7(),
  postingKind: "test",
  fxRateId,
  lines,
});

export const wire = (amount: bigint | number, currency: CurrencyCode) => ({
  amount_minor: String(amount),
  currency,
});
