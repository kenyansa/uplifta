import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: it needs the real sandboxes, their keys in .env, and
// several minutes. Run `npm run test:paypal` or `npm run test:daraja` after
// changing that adapter.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "donation-sandbox",
    include: ["test/sandbox/*.test.ts"],
    globalSetup: ["../../packages/test-utils/src/vitest/postgres.setup.ts"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
