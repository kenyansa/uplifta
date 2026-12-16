import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "vault-svc",
    include: ["test/**/*.test.ts"],
    globalSetup: ["../../packages/test-utils/src/vitest/postgres.setup.ts", "test/vault.setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
