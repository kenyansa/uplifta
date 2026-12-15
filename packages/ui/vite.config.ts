// Serves the component gallery: `npm run ui-kit`.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ["@uplifta/source", "module", "browser", "development|production"] },
  server: { port: 5170, strictPort: true, open: false },
  build: { outDir: "build/ui-kit", rolldownOptions: { input: "ui-kit/index.html" } },
});
