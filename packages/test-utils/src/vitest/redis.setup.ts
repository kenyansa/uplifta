// Vitest globalSetup: one Redis container for the whole test project.
// Tests read the URL with `inject("redisUrl")`.
import type { TestProject } from "vitest/node";
import { startRedis } from "../containers.ts";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const redis = await startRedis();
  project.provide("redisUrl", redis.url);
  return () => redis.stop();
}
