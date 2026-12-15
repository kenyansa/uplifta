import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import fullOriginal from "../../../logo/uplifta-logo-full.svg?raw";
import symbolOriginal from "../../../logo/uplifta-logo.svg?raw";
import { COLORS, Logo } from "../src/index.ts";
import { ICONS } from "../scripts/icon-specs.ts";
import "../styles.css";

const icons = import.meta.glob<string>("../icons/*", {
  query: "?url&no-inline",
  import: "default",
  eager: true,
});
const iconUrl = (file: string) => {
  const url = icons[`../icons/${file}`];
  if (url === undefined) throw new Error(`icons/${file} is missing`);
  return url;
};

async function load(src: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

const svgUrl = (svg: string) => URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));

function pixels(
  width: number,
  height: number,
  paint: (c: OffscreenCanvasRenderingContext2D) => void,
) {
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (context === null) throw new Error("no canvas");
  paint(context);
  return context.getImageData(0, 0, width, height).data;
}

/** Mean difference per channel, 0 to 255. */
function difference(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  expect(a.length).toBe(b.length);
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return total / a.length;
}

/** The size the logo is drawn at, without the clear space around it. */
function contentSize(image: HTMLImageElement) {
  const box = image.getBoundingClientRect();
  const padding = Number(getComputedStyle(image).paddingLeft.replace("px", ""));
  return { width: box.width - 2 * padding, height: box.height - 2 * padding };
}

describe("Logo", () => {
  it("shrinks in proportion when there is no room for it", async () => {
    const screen = await render(
      <div className="w-40">
        <Logo variant="full" height={130} />
      </div>,
    );
    const image = screen.getByRole("img").element() as HTMLImageElement;
    await image.decode();
    expect(image.getBoundingClientRect().width).toBe(160);
    const { width, height } = contentSize(image);
    expect(width / height).toBeCloseTo(779 / 260, 2);
  });

  it.each([
    { variant: "symbol", height: 16, original: symbolOriginal, ratio: 1 },
    { variant: "symbol", height: 240, original: symbolOriginal, ratio: 1 },
    { variant: "full", height: 32, original: fullOriginal, ratio: 779 / 260 },
    { variant: "full", height: 260, original: fullOriginal, ratio: 779 / 260 },
  ] as const)("shows the $variant file from logo/ unchanged at $height px", async (c) => {
    const screen = await render(<Logo variant={c.variant} height={c.height} />);
    const image = screen.getByRole("img").element() as HTMLImageElement;
    await image.decode();

    expect(await (await fetch(image.currentSrc)).text()).toBe(c.original);

    // And as drawn: same pixels as the original file, and not stretched.
    const { width, height } = contentSize(image);
    expect(height).toBeCloseTo(c.height, 1);
    expect(width / height).toBeCloseTo(c.ratio, 2);
    const original = await load(svgUrl(c.original));
    const [w, h] = [Math.round(width), c.height];
    const drawn = pixels(w, h, (ctx) => {
      ctx.drawImage(image, 0, 0, w, h);
    });
    expect(drawn.some((v) => v > 0)).toBe(true);
    expect(
      difference(
        drawn,
        pixels(w, h, (ctx) => {
          ctx.drawImage(original, 0, 0, w, h);
        }),
      ),
    ).toBe(0);
  });

  it("keeps one leg of the U clear on every side", async () => {
    const screen = await render(<Logo variant="symbol" height={240} />);
    const padding = getComputedStyle(screen.getByRole("img").element()).padding;
    const marginInFile = 30;
    const legWidth = 40;
    expect(padding).toBe(`${String(legWidth - marginInFile)}px`);
  });

  it("is named once for screen readers, or not at all when decorative", async () => {
    const screen = await render(<Logo variant="full" height={64} />);
    await expect.element(screen.getByRole("img", { name: /^Uplifta/ })).toBeVisible();
    await screen.rerender(<Logo variant="full" height={64} decorative />);
    expect(screen.container.querySelector("img")?.alt).toBe("");
  });
});

describe("icons", () => {
  it("favicon.svg is the symbol file itself", async () => {
    expect(await (await fetch(iconUrl("favicon.svg"))).text()).toBe(symbolOriginal);
  });

  it.each(ICONS)(
    "$file is the current symbol at $size px",
    async ({ file, size, background, scale }) => {
      const icon = await load(iconUrl(file));
      expect([icon.naturalWidth, icon.naturalHeight]).toEqual([size, size]);
      const symbol = await load(svgUrl(symbolOriginal));
      const expected = pixels(size, size, (ctx) => {
        if (background === "ivory") {
          ctx.fillStyle = COLORS.ivory;
          ctx.fillRect(0, 0, size, size);
        }
        const inset = (size * (1 - scale)) / 2;
        ctx.drawImage(symbol, inset, inset, size * scale, size * scale);
      });
      const actual = pixels(size, size, (ctx) => {
        ctx.drawImage(icon, 0, 0);
      });
      expect(difference(actual, expected)).toBeLessThan(1);
    },
  );

  it("the maskable icon keeps the whole U inside the circle Android may crop to", async () => {
    const icon = await load(iconUrl("icon-maskable-512.png"));
    const data = pixels(512, 512, (ctx) => {
      ctx.drawImage(icon, 0, 0);
    });
    const corner = data.slice(0, 3);
    for (let i = 0; i < data.length; i += 4) {
      const [x, y] = [(i / 4) % 512, Math.floor(i / 4 / 512)];
      if (Math.hypot(x - 255.5, y - 255.5) <= 0.4 * 512) continue;
      const off = Math.max(
        ...[0, 1, 2].map((c) => Math.abs((data[i + c] ?? 0) - (corner[c] ?? 0))),
      );
      if (off > 2) throw new Error(`drawn outside the safe circle at ${String(x)},${String(y)}`);
    }
  });
});

describe("fonts", () => {
  it.each(["font-sans", "font-data"])(
    "%s loads its own font, with equal-width digits",
    async (family) => {
      const screen = await render(
        <div className={family}>
          {["1111111111", "0000000000", "8888888888"].map((digits) => (
            <span key={digits} className="absolute tabular-nums">
              {digits}
            </span>
          ))}
        </div>,
      );
      await document.fonts.ready;
      const spans = [...screen.container.querySelectorAll("span")];
      const name = getComputedStyle(spans[0] as Element)
        .fontFamily.split(",")[0]
        ?.replaceAll('"', "");
      expect(
        [...document.fonts].some(
          (f) => f.family.replaceAll('"', "") === name && f.status === "loaded",
        ),
      ).toBe(true);
      expect(new Set(spans.map((s) => s.getBoundingClientRect().width)).size).toBe(1);
    },
  );
});
