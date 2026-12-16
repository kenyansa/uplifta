import { defineConfig } from "vitest/config";

// PayPal's real card fields. Needs the local stack, the services and the site
// running (README), so not part of `npm test`.
export default defineConfig({
  test: { include: ["test/sandbox/*.test.ts"], testTimeout: 150_000, fileParallelism: false },
});
