// The app icons, all made from logo/uplifta-logo.svg. Shared by the script
// that writes them and the test that checks them.
export interface IconSpec {
  file: string;
  size: number;
  /** Platforms that fill transparency with black get ivory instead. */
  background: "transparent" | "ivory";
  /** Size of the logo file within the icon. */
  scale: number;
}

export const ICONS: readonly IconSpec[] = [
  { file: "favicon-32.png", size: 32, background: "transparent", scale: 1 },
  { file: "apple-touch-icon.png", size: 180, background: "ivory", scale: 0.9 },
  { file: "icon-192.png", size: 192, background: "transparent", scale: 1 },
  { file: "icon-512.png", size: 512, background: "transparent", scale: 1 },
  // Android may crop this to a circle of 80%: the whole U must fit inside it.
  { file: "icon-maskable-512.png", size: 512, background: "ivory", scale: 0.7 },
];
