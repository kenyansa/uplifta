import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "db",
    include: ["test/**/*.test.ts"],
    globalSetup: ["../test-utils/src/vitest/postgres.setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
