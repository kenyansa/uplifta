import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: it runs the whole platform for a quarter of an hour
// and more, because no waiting time is shortened. `npm run test:chaos`.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "chaos",
    include: ["chaos/*.test.ts"],
    globalSetup: [
      "../../packages/test-utils/src/vitest/postgres.setup.ts",
      "../../packages/test-utils/src/vitest/redis.setup.ts",
    ],
    fileParallelism: false,
    reporters: ["verbose"],
    testTimeout: 3_600_000,
    hookTimeout: 1_800_000,
  },
});
