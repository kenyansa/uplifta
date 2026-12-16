import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: it needs PayPal's sandbox, its keys in .env, and
// several minutes. Run with `npm run test:paypal` after changing the adapter.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "donation-paypal",
    include: ["test/paypal/*.test.ts"],
    globalSetup: ["../../packages/test-utils/src/vitest/postgres.setup.ts"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
