import type { ReactNode } from "react";
import { ToneMark, type Tone } from "./tone.tsx";

export interface StatusBadgeProps {
  tone: Tone;
  /** Always text: the colour and icon only support it. */
  children: ReactNode;
}

export function StatusBadge({ tone, children }: StatusBadgeProps) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-forest/15 bg-white py-0.5 pr-2.5 pl-1 text-sm font-medium whitespace-nowrap text-forest">
      <ToneMark tone={tone} />
      {children}
    </span>
  );
}
