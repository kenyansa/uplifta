import { defineProject } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

export default defineProject({
  ...workspaceTestDefaults,
  test: {
    name: "auth",
    include: ["test/*.test.ts"],
  },
});
