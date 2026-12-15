/**
 * The brand colours (CLAUDE.md §11.2), for code that needs a value rather
 * than a class, such as charts. In markup use the classes: `bg-forest`.
 */
export const COLORS = {
  forest: "#123c35",
  lime: "#d7f36a",
  ivory: "#f5f6f0",
  sage: "#347d69",
  amber: "#f0a65a",
  danger: "#b42318",
  white: "#ffffff",
} as const;

export type ColorToken = keyof typeof COLORS;
