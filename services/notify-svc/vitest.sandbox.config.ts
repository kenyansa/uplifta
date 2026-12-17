import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: it needs the real sandbox, and its key in .env.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "notify-sandbox",
    include: ["test/sandbox/*.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 180_000,
  },
});
