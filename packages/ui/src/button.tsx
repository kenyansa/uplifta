import type { ComponentProps } from "react";
import { cx } from "./cx.ts";

// Hover swaps to another checked colour pair, never an in-between shade.
const VARIANTS = {
  primary:
    "border-lime bg-lime text-forest not-disabled:hover:border-forest not-disabled:hover:bg-forest not-disabled:hover:text-lime",
  secondary:
    "border-sage bg-sage text-white not-disabled:hover:border-forest not-disabled:hover:bg-forest",
  outline:
    "border-forest bg-white text-forest not-disabled:hover:bg-forest not-disabled:hover:text-white",
  danger:
    "border-danger bg-danger text-white not-disabled:hover:bg-white not-disabled:hover:text-danger",
} as const;

const SHAPE =
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-full border-2 font-semibold " +
  "motion-safe:transition-colors disabled:cursor-not-allowed disabled:opacity-50";

const SIZES = { md: "min-h-11 px-5 text-base", sm: "min-h-8 px-3 text-sm" } as const;

export interface ButtonProps extends Omit<ComponentProps<"button">, "className" | "style"> {
  /** `danger` is for destructive actions: delete, reject, reverse. */
  variant?: keyof typeof VARIANTS;
  size?: keyof typeof SIZES;
  /** The action is under way: shows it, and blocks a second click. */
  pending?: boolean;
}

/** For a link that looks like a button, such as a router's `<Link>`. */
export function buttonClass(
  variant: keyof typeof VARIANTS = "primary",
  size: keyof typeof SIZES = "md",
): string {
  return cx(SHAPE, SIZES[size], VARIANTS[variant]);
}

/** A button that does not submit a form unless told to with `type="submit"`. */
export function Button({
  variant = "primary",
  size = "md",
  pending = false,
  type = "button",
  disabled = false,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      className={buttonClass(variant, size)}
    >
      {pending && (
        <span
          aria-hidden="true"
          className="size-4 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin"
        />
      )}
      {children}
    </button>
  );
}
