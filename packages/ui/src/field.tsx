import { useId, type ComponentProps, type ReactNode } from "react";
import { cx } from "./cx.ts";
import { ToneMark } from "./tone.tsx";

interface FieldProps {
  label: ReactNode;
  /** Help shown under the label, read out with the control. */
  hint?: ReactNode;
  /** What is wrong and how to fix it. Marks the control invalid. */
  error?: ReactNode;
}

const CONTROL =
  "min-h-11 w-full rounded-lg border bg-white px-3 text-base text-forest placeholder:text-forest/70 " +
  "disabled:cursor-not-allowed disabled:opacity-50";

function useField({ label, hint, error }: FieldProps, givenId: string | undefined) {
  const generated = useId();
  const id = givenId ?? generated;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = hasError ? `${id}-error` : undefined;
  return {
    control: {
      id,
      "aria-invalid": hasError || undefined,
      "aria-describedby": cx(hintId, errorId) || undefined,
      className: cx(CONTROL, hasError ? "border-2 border-danger" : "border-forest/60"),
    },
    wrap: (control: ReactNode) => (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
        </label>
        {hint !== undefined && (
          <p id={hintId} className="text-sm text-forest/75">
            {hint}
          </p>
        )}
        {control}
        {hasError && (
          <p id={errorId} className="flex items-center gap-1.5 text-sm font-medium text-danger">
            <ToneMark tone="danger" />
            {error}
          </p>
        )}
      </div>
    ),
  };
}

type ControlProps<T extends "input" | "select"> = Omit<
  ComponentProps<T>,
  "className" | "style" | "aria-invalid" | "aria-describedby"
>;

export type InputProps = FieldProps & ControlProps<"input">;

/**
 * A labelled text input. For amounts use `inputMode="decimal"`, not
 * `type="number"`: the value must stay a string until packages/money parses it.
 */
export function Input({ label, hint, error, id, ...rest }: InputProps) {
  const field = useField({ label, hint, error }, id);
  return field.wrap(<input {...rest} {...field.control} />);
}

export type SelectProps = FieldProps & ControlProps<"select">;

/** A labelled native select: accessible, and fast on low-end phones. */
export function Select({ label, hint, error, id, children, ...rest }: SelectProps) {
  const field = useField({ label, hint, error }, id);
  return field.wrap(
    <select {...rest} {...field.control}>
      {children}
    </select>,
  );
}
