// What makes Field an app that opens without a network: its manifest, its
// icons and its service worker, all made when it is built.
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// From the source: this runs before anything is built.
import { COLORS } from "../../packages/ui/src/tokens.ts";
import type { Plugin } from "vite";

const ICONS = fileURLToPath(new URL("../../packages/ui/icons/", import.meta.url));
const icon = (src: string, size: number, purpose = "any") => ({
  src: `/${src}`,
  sizes: `${String(size)}x${String(size)}`,
  type: "image/png",
  purpose,
});
const MANIFEST = {
  id: "/",
  name: "Uplifta Field",
  short_name: "Field",
  description: "Census and enrollment, with or without a network",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: COLORS.ivory,
  theme_color: COLORS.ivory,
  icons: [
    icon("icon-192.png", 192),
    icon("icon-512.png", 512),
    icon("icon-maskable-512.png", 512, "maskable"),
  ],
};

/** Fonts for other scripts are left out: nobody should pay to download them. */
const isNeeded = (file: string) =>
  file !== "sw.js" &&
  (!file.endsWith(".woff2") || /plus-jakarta-sans-latin(-ext)?-wght/.test(file));

/**
 * Answers from the files it took in when it was installed. A new version waits
 * until the app is closed, so nothing changes under a form that is half filled
 * in. What the gateway says is never kept here: it would not be encrypted.
 */
const worker = (version: string, files: readonly string[]) => `
const CACHE = ${JSON.stringify(`field-${version}`)};
const FILES = ${JSON.stringify(files)};
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" })))));
});
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  const wanted = request.mode === "navigate" ? "/index.html" : url.pathname;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(wanted))
    .then((known) => known ?? fetch(request)));
});
`;

export function pwa(): Plugin {
  let outDir = "";
  return {
    name: "field-pwa",
    apply: "build",
    configResolved: (config) => {
      outDir = join(config.root, config.build.outDir);
      if (config.build.outDir.startsWith("/")) outDir = config.build.outDir;
    },
    transformIndexHtml: () => [
      { tag: "link", attrs: { rel: "manifest", href: "/manifest.webmanifest" }, injectTo: "head" },
      { tag: "link", attrs: { rel: "apple-touch-icon", href: "/icon-192.png" }, injectTo: "head" },
    ],
    closeBundle: {
      order: "post",
      handler: () => {
        for (const { src } of MANIFEST.icons) copyFileSync(join(ICONS, src), join(outDir, src));
        writeFileSync(join(outDir, "manifest.webmanifest"), JSON.stringify(MANIFEST));
        const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name).slice(outDir.length + 1))
          .filter(isNeeded)
          .sort();
        const hash = createHash("sha256");
        for (const file of files) hash.update(file).update(readFileSync(join(outDir, file)));
        writeFileSync(
          join(outDir, "sw.js"),
          worker(
            hash.digest("hex").slice(0, 16),
            files.map((file) => `/${file}`),
          ),
        );
      },
    },
  };
}
