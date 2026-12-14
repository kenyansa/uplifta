import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "outbox",
    include: ["test/**/*.test.ts"],
    globalSetup: [
      "../test-utils/src/vitest/postgres.setup.ts",
      "../test-utils/src/vitest/redpanda.setup.ts",
    ],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
