// The files in assets/ are exact copies of logo/ (a test compares the bytes).
// They are shown as images, untouched: never recoloured or redrawn. Without
// `no-inline`, Vite embeds small SVGs and rewrites them on the way.
const FILES = {
  full: {
    src: new URL("../assets/uplifta-logo-full.svg?no-inline", import.meta.url).href,
    width: 779,
    height: 260,
    alt: "Uplifta. Empowering lives. Enabling change.",
  },
  symbol: {
    src: new URL("../assets/uplifta-logo.svg?no-inline", import.meta.url).href,
    width: 240,
    height: 240,
    alt: "Uplifta",
  },
} as const;

/**
 * The clear space around the logo is one leg of the U: 40 units. The files
 * carry a 30-unit margin, so the component adds the other 10.
 */
const EXTRA_CLEAR_SPACE = 10;

export interface LogoProps {
  variant: "full" | "symbol";
  /** Height in pixels where there is room; the width follows. The clear space is added around it. */
  height: number;
  /** Set when text beside it already says "Uplifta", so it is not read out twice. */
  decorative?: boolean;
}

/** For light backgrounds only (ivory, white): on forest the arrow disappears (§11). */
export function Logo({ variant, height, decorative = false }: LogoProps) {
  const file = FILES[variant];
  const scale = height / file.height;
  const width = file.width * scale;
  const clearSpace = EXTRA_CLEAR_SPACE * scale;
  return (
    <img
      src={file.src}
      alt={decorative ? "" : file.alt}
      width={width}
      height={height}
      // On a screen too narrow for it, the whole logo shrinks in proportion.
      style={{
        boxSizing: "border-box",
        padding: clearSpace,
        width: width + 2 * clearSpace,
        maxWidth: "100%",
        height: "auto",
      }}
    />
  );
}
