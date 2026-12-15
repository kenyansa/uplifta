import { AlertIcon, CheckIcon, CrossIcon, DotIcon, ProgressIcon } from "./icons.tsx";

/**
 * What a status means, not how it looks: each tone has its own icon as well
 * as its colour, so colour is never the only signal (§11.2).
 */
export type Tone = "neutral" | "progress" | "success" | "attention" | "danger";

const MARKS = {
  neutral: { className: "bg-forest text-white", Icon: DotIcon },
  progress: { className: "bg-lime text-forest", Icon: ProgressIcon },
  success: { className: "bg-sage text-white", Icon: CheckIcon },
  attention: { className: "bg-amber text-forest", Icon: AlertIcon },
  danger: { className: "bg-danger text-white", Icon: CrossIcon },
} as const;

/** The round coloured mark used by StatusBadge and Toast. */
export function ToneMark({ tone }: { tone: Tone }) {
  const { className, Icon } = MARKS[tone];
  return (
    <span
      data-tone={tone}
      className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[0.625rem] ${className}`}
    >
      <Icon />
    </span>
  );
}
