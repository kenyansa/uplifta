import type { ReactNode } from "react";

export interface EmptyStateProps {
  title: ReactNode;
  /** Why it is empty, or what to do next. */
  description?: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      <p className="text-lg font-bold">{title}</p>
      {description !== undefined && <p className="max-w-prose text-forest/75">{description}</p>}
      {action !== undefined && <div className="mt-3">{action}</div>}
    </div>
  );
}
