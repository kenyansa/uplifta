// Vitest globalSetup: one Vault for the project, set up as `infra:up` does it.
import type { TestProject } from "vitest/node";
// The source itself: in a global setup the package name would mean its build.
import { startVault } from "../../../packages/test-utils/src/containers.ts";
import { openVault, provisionVault } from "../../../scripts/lib/vault.ts";

declare module "vitest" {
  export interface ProvidedContext {
    vault: { url: string; rootToken: string; serviceToken: string };
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const vault = await startVault();
  const { rootToken } = await openVault(vault.url, undefined);
  const serviceToken = await provisionVault(vault.url, rootToken);
  project.provide("vault", { url: vault.url, rootToken, serviceToken });
  return () => vault.stop();
}
