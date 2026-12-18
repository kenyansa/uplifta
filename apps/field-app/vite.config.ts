import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { contentSecurityPolicy, headersFor } from "./csp.ts";
import { pwa } from "./pwa.ts";

/** Where officers sign in. The build has it in it, and in its security policy. */
const given = process.env["AUTH_ISSUER"]?.trim() ?? "";
const issuer = given === "" ? "http://localhost:8180/realms/uplifta" : given;

// The app and the API share one origin. Here Vite passes /api on; in AWS, CloudFront does.
const proxy = { "/api": { target: process.env["GATEWAY_URL"] ?? "http://127.0.0.1:4000" } };

export default defineConfig({
  define: { __AUTH_ISSUER__: JSON.stringify(issuer) },
  plugins: [
    react(),
    tailwindcss(),
    pwa(),
    {
      // Also in the page, so that it holds wherever the files are served from.
      // Not while developing: Vite's live reload needs a script of its own.
      name: "content-security-policy",
      apply: "build",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: contentSecurityPolicy(issuer),
          },
          injectTo: "head-prepend",
        },
      ],
    },
  ],
  resolve: { conditions: ["@uplifta/source", "module", "browser", "development|production"] },
  // Small fonts would become data: URLs, which the policy refuses.
  build: { assetsInlineLimit: 0 },
  server: { port: 5173, strictPort: true, proxy },
  preview: { port: 5173, strictPort: true, proxy, headers: headersFor(issuer) },
});
