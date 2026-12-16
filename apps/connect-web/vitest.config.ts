import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// The whole journey in a real browser, against the real services: slow, so one file.
export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "connect-web",
    include: ["test/*.test.ts"],
    globalSetup: [
      "../../packages/test-utils/src/vitest/postgres.setup.ts",
      "../../packages/test-utils/src/vitest/redis.setup.ts",
      "../../packages/test-utils/src/vitest/redpanda.setup.ts",
    ],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
