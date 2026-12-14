// Vitest globalSetup: one Redpanda container for the whole test project.
// Tests read the brokers with `inject("kafkaBrokers")` and use unique topics.
import type { TestProject } from "vitest/node";
import { startRedpanda } from "../containers.ts";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const redpanda = await startRedpanda();
  project.provide("kafkaBrokers", redpanda.brokers);
  return () => redpanda.stop();
}
