// Vitest globalSetup: one Postgres container for the whole test project.
// Tests read the URL with `inject("pgUrl")` and create their own database.
import type { TestProject } from "vitest/node";
import { startPostgres } from "../containers.ts";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const pg = await startPostgres();
  project.provide("pgUrl", pg.url);
  return () => pg.stop();
}
