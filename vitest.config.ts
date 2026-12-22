import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "./vitest.shared.ts";

// One root run across every workspace. Each workspace with tests adds its own
// vitest.config.ts and is picked up here automatically.
export default defineConfig({
  test: {
    projects: [
      {
        ...workspaceTestDefaults,
        test: {
          name: "repo",
          include: ["scripts/**/*.test.ts"],
        },
      },
      "apps/*/vitest.config.ts",
      "services/*/vitest.config.ts",
      "packages/*/vitest.config.ts",
    ],
  },
});
