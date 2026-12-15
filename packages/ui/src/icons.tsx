import type { ReactNode } from "react";

// Decorative: always next to text that says the same, so hidden from screen readers.
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const CheckIcon = () => (
  <Icon>
    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
  </Icon>
);
export const CrossIcon = () => (
  <Icon>
    <path d="M4 4 12 12M12 4 4 12" />
  </Icon>
);
export const AlertIcon = () => (
  <Icon>
    <path d="M8 3V9M8 12.5V12.6" />
  </Icon>
);
export const ProgressIcon = () => (
  <Icon>
    <path d="M3 8H13M9 4 13 8 9 12" />
  </Icon>
);
export const DotIcon = () => (
  <Icon>
    <path d="M5 8H11" />
  </Icon>
);
