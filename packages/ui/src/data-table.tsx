import { useId, type ReactNode } from "react";
import { cx } from "./cx.ts";

export interface Column<Row> {
  key: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  /** `end` for amounts and counts, so their digits line up. */
  align?: "start" | "end";
  /** This column names the row, e.g. the batch number. Read out with each cell. */
  rowHeader?: boolean;
}

export interface DataTableProps<Row> {
  /** What the table lists. Shown above it, and its name for screen readers. */
  caption: ReactNode;
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** Shown instead of the table when there are no rows: an EmptyState. */
  empty: ReactNode;
}

export function DataTable<Row>({ caption, columns, rows, rowKey, empty }: DataTableProps<Row>) {
  const captionId = useId();
  if (rows.length === 0) return <>{empty}</>;
  return (
    // Wide tables scroll inside this box, which keyboards must be able to reach.
    <div
      role="region"
      aria-labelledby={captionId}
      tabIndex={0}
      className="relative overflow-x-auto rounded-2xl border border-forest/15 bg-white"
    >
      <table className="w-full border-collapse text-left font-data text-sm tabular-nums">
        <caption id={captionId} className="px-4 py-3 text-left font-sans text-base font-bold">
          {caption}
        </caption>
        <thead>
          <tr className="border-y border-forest/15 bg-ivory">
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={cx("px-4 py-2 font-semibold", column.align === "end" && "text-right")}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)} className="border-b border-forest/10 last:border-b-0">
              {columns.map((column) => {
                const className = cx("px-4 py-2.5", column.align === "end" && "text-right");
                return column.rowHeader === true ? (
                  <th
                    key={column.key}
                    scope="row"
                    className={cx(className, "font-medium whitespace-nowrap")}
                  >
                    {column.cell(row)}
                  </th>
                ) : (
                  <td key={column.key} className={className}>
                    {column.cell(row)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
