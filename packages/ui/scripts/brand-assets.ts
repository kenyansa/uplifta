// npm run brand:assets -w @uplifta/ui
//
// Copies the logo from logo/ and draws the icons from it. Run it when a file
// in logo/ changes; a test fails until then.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { COLORS } from "../src/tokens.ts";
import { ICONS } from "./icon-specs.ts";

const ui = join(import.meta.dirname, "..");
const logo = join(ui, "..", "..", "logo");
const icons = join(ui, "icons");
mkdirSync(icons, { recursive: true });

for (const file of ["uplifta-logo.svg", "uplifta-logo-full.svg"]) {
  copyFileSync(join(logo, file), join(ui, "assets", file));
}
copyFileSync(join(logo, "uplifta-logo.svg"), join(icons, "favicon.svg"));

const symbol = readFileSync(join(logo, "uplifta-logo.svg")).toString("base64");
const browser = await chromium.launch();
try {
  for (const { file, size, background, scale } of ICONS) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const fill = background === "ivory" ? COLORS.ivory : "transparent";
    await page.setContent(
      `<body style="margin:0;display:grid;place-items:center;height:100vh;background:${fill}">` +
        `<img width="${String(size * scale)}" src="data:image/svg+xml;base64,${symbol}"></body>`,
    );
    await page.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    writeFileSync(join(icons, file), await page.screenshot({ omitBackground: true }));
    await page.close();
    process.stdout.write(`icons/${file}\n`);
  }
} finally {
  await browser.close();
}
