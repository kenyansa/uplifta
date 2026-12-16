import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { HEADERS, contentSecurityPolicy } from "./csp.ts";

// The site and the API share one origin, so the session cookie belongs to one
// site (ADR-0008). Here Vite passes /api on; in AWS, CloudFront does.
const proxy = { "/api": { target: process.env["GATEWAY_URL"] ?? "http://127.0.0.1:4000" } };

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      // Also in the page, so that it holds wherever the files are served from.
      // Not while developing: Vite's live reload needs a script of its own.
      name: "content-security-policy",
      apply: "build",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy() },
          injectTo: "head-prepend",
        },
      ],
    },
  ],
  resolve: { conditions: ["@uplifta/source", "module", "browser", "development|production"] },
  // Small fonts would become data: URLs, which the policy refuses.
  build: { assetsInlineLimit: 0 },
  server: { port: 5171, strictPort: true, proxy },
  preview: { port: 5171, strictPort: true, proxy, headers: HEADERS },
});
