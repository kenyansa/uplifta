// WCAG 2.1 AA for every text and background pair the components use, measured
// by axe in a real browser on the gallery page, plus what axe does not measure.
import axe from "axe-core";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { COLORS } from "../src/index.ts";
import "../styles.css";
import { UiKit } from "../ui-kit/ui-kit.tsx";

afterEach(() => page.viewport(1280, 900));

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/** Violations, and contrast that axe could not work out, which is no pass either. */
async function problems(context: axe.ElementContext): Promise<string[]> {
  const result = await axe.run(context, { runOnly: { type: "tag", values: TAGS } });
  return [
    ...result.violations,
    ...result.incomplete.filter((r) => r.id === "color-contrast"),
  ].flatMap((rule) =>
    rule.nodes.map((node) => `${rule.id}: ${node.html} ${node.any[0]?.message ?? ""}`),
  );
}

async function checkedTexts(): Promise<number> {
  const result = await axe.run(document.body, { runOnly: ["color-contrast"] });
  return result.passes.flatMap((rule) => rule.nodes).length;
}

it("the gallery passes axe's WCAG 2.1 AA rules, contrast included", async () => {
  const screen = await render(<UiKit />);
  await screen.getByRole("button", { name: "Show success toast" }).click();
  await screen.getByRole("button", { name: "Show error toast" }).click();
  await expect.element(screen.getByText("Transfer failed")).toBeVisible();
  expect(await problems(document.body)).toEqual([]);
  expect(await checkedTexts()).toBeGreaterThan(60); // it did measure something
});

it("fits a phone without scrolling sideways, and still passes", async () => {
  await page.viewport(360, 740);
  await render(<UiKit />);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(360);
  expect(await problems(document.body)).toEqual([]);
});

it("buttons keep their contrast while hovered", async () => {
  const screen = await render(<UiKit />);
  const buttons = [...screen.container.querySelectorAll<HTMLButtonElement>("button:enabled")];
  expect(buttons.length).toBeGreaterThan(6);
  for (const button of buttons) {
    const before = getComputedStyle(button).backgroundColor;
    await userEvent.hover(button);
    expect(getComputedStyle(button).backgroundColor, button.textContent).not.toBe(before);
    expect(await problems(button)).toEqual([]);
  }
});

// --- Icons, borders and focus rings need 3:1 (WCAG 1.4.11), which axe skips. ---

type Rgb = [number, number, number];

/** The colour as painted on white, after the browser has resolved it. */
function painted(css: string): Rgb {
  const canvas = new OffscreenCanvas(1, 1);
  const draw = canvas.getContext("2d");
  if (draw === null) throw new Error("no canvas");
  draw.fillStyle = COLORS.white;
  draw.fillRect(0, 0, 1, 1);
  draw.fillStyle = css;
  draw.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = draw.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

function contrast(a: Rgb, b: Rgb): number {
  const luminance = (rgb: Rgb) => {
    const [r = 0, g = 0, b = 0] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

it("status icons stand out 3:1 from their circle", async () => {
  const screen = await render(<UiKit />);
  const marks = [...screen.container.querySelectorAll("[data-tone]")];
  expect(new Set(marks.map((m) => m.getAttribute("data-tone"))).size).toBe(5);
  for (const mark of marks) {
    const { color, backgroundColor } = getComputedStyle(mark);
    expect(contrast(painted(color), painted(backgroundColor))).toBeGreaterThanOrEqual(3);
  }
});

it("input borders stand out 3:1 from the input and from the page", async () => {
  const screen = await render(<UiKit />);
  for (const control of screen.container.querySelectorAll("input:enabled, select:enabled")) {
    const border = painted(getComputedStyle(control).borderTopColor);
    expect(contrast(border, painted(COLORS.white))).toBeGreaterThanOrEqual(3);
    expect(contrast(border, painted(COLORS.ivory))).toBeGreaterThanOrEqual(3);
  }
});

it("the focus ring shows on every background", async () => {
  const screen = await render(<UiKit />);
  await userEvent.keyboard("{Tab}");
  const focused = document.activeElement;
  expect(screen.container.contains(focused)).toBe(true);
  const style = getComputedStyle(focused ?? document.body);
  expect(style.outlineStyle).toBe("solid");
  const outer = painted(style.outlineColor);
  const inner = painted(style.boxShadow.replace(/\).*$/, ")"));
  for (const background of Object.values(COLORS)) {
    const best = Math.max(
      contrast(outer, painted(background)),
      contrast(inner, painted(background)),
    );
    expect(best, background).toBeGreaterThanOrEqual(3);
  }
});

it("the CSS theme and tokens.ts hold the same colours, and no others exist", () => {
  const root = getComputedStyle(document.documentElement);
  for (const [name, value] of Object.entries(COLORS)) {
    const css = root.getPropertyValue(`--color-${name}`).trim();
    expect(painted(css), name).toEqual(painted(value));
  }
  expect(root.getPropertyValue("--color-red-500")).toBe("");
});
