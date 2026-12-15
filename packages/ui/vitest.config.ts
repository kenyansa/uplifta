import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { defineProject } from "vitest/config";

// A real browser: contrast, fonts, focus and SVG rendering cannot be checked
// in a simulated DOM. Needs `npx playwright install chromium` once.
export default defineProject({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ["@uplifta/source", "module", "browser", "development|production"] },
  optimizeDeps: { include: ["axe-core", "react/jsx-dev-runtime", "react-dom/client"] },
  test: {
    name: "ui",
    include: ["test/**/*.test.tsx"],
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright({ contextOptions: { reducedMotion: "reduce" } }),
      instances: [{ browser: "chromium", viewport: { width: 1280, height: 900 } }],
    },
  },
});
