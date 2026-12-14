import { fileURLToPath } from "node:url";
import type { MigrationSet } from "@uplifta/db";

/** The inbox tables. Run them with the service's own migrations. */
export const inboxMigrations: MigrationSet = {
  name: "inbox",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};
