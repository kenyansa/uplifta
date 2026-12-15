import { defineConfig } from "vitest/config";

// `npm test` uses two workers: many projects start Postgres or Kafka
// containers, and with more, a four-core machine is so busy that tests time out.
//
// One root run across every workspace. Each workspace with tests adds its own
// vitest.config.ts and is picked up here automatically.
export default defineConfig({
  test: {
    projects: [
      {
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
