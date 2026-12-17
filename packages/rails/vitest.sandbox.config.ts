import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: it needs the real sandboxes, their keys in .env,
// Docker for a public address, and some minutes.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "rails-sandbox",
    include: ["test/sandbox/*.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 180_000,
  },
});
