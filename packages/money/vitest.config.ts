import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "money",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
  },
});
