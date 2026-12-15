import { useId, type ReactNode } from "react";
import { cx } from "./cx.ts";

export interface CardProps {
  title?: ReactNode;
  /** Level of the title in the page's outline. Default 2. */
  headingLevel?: 2 | 3 | 4;
  /** `forest` is for dark panels. Do not put the logo on it. */
  surface?: "white" | "forest";
  children: ReactNode;
}

export function Card({ title, headingLevel = 2, surface = "white", children }: CardProps) {
  const id = useId();
  const Heading = `h${String(headingLevel)}` as "h2" | "h3" | "h4";
  return (
    <section
      aria-labelledby={title === undefined ? undefined : id}
      className={cx(
        "rounded-2xl border p-6",
        surface === "white"
          ? "border-forest/15 bg-white text-forest"
          : "border-forest bg-forest text-ivory",
      )}
    >
      {title !== undefined && (
        <Heading id={id} className="mb-4 text-lg font-bold">
          {title}
        </Heading>
      )}
      {children}
    </section>
  );
}
