import { fileURLToPath } from "node:url";
import type { MigrationSet } from "@uplifta/db";

/** The outbox table. Run it with the service's own migrations: `migrate({ sets: [outboxMigrations, ...] })`. */
export const outboxMigrations: MigrationSet = {
  name: "outbox",
  // ../migrations from both src/ and dist/.
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};
