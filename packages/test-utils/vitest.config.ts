import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "test-utils",
    include: ["test/**/*.test.ts"],
    globalSetup: ["./src/vitest/redpanda.setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
