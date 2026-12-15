import { defineConfig } from "vitest/config";
import { workspaceTestDefaults } from "../../vitest.shared.ts";

// Not part of `npm test`: starting Keycloak takes every core for a minute or
// more, and beside the other tests' containers it may not start at all. Run
// with `npm run test:realm`; CI does so on every push.
export default defineConfig({
  ...workspaceTestDefaults,
  test: {
    name: "auth-keycloak",
    include: ["test/keycloak/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 420_000,
  },
});
