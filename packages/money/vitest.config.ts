import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "money",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
  },
});
