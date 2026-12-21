import type { Rail } from "@uplifta/contracts";
import { isPositive, parse, toDecimalString, type CurrencyCode } from "@uplifta/money";
import { StatementError, type StatementLine } from "./types.ts";

/** The names of a statement's columns. */
export interface StatementColumns {
  railId: string;
  reference: string;
  amount: string;
  at: string;
  /** Hours ahead of UTC, where its times do not say so themselves. */
  utcOffsetHours?: number;
}

/** CSV as in RFC 4180: quotes around anything, and two for one inside. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y;
  const body = text.replace(/^\uFEFF/, "");
  while (cell.lastIndex < body.length) {
    const at = cell.lastIndex;
    const match = cell.exec(body);
    if (match === null) {
      throw new StatementError(`not a CSV file, from character ${String(at)} on`);
    }
    const [, quoted, plain = "", end] = match;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (end !== ",") {
      rows.push(row);
      row = [];
    } else if (cell.lastIndex === body.length) row.push("");
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

function time(text: string, utcOffsetHours: number | undefined): Date | undefined {
  const local = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(text);
  const iso =
    utcOffsetHours === undefined
      ? /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.exec(text)?.[0]
      : local && `${local[1] ?? ""}T${local[2] ?? ""}Z`;
  const at = new Date(iso ?? NaN);
  if (Number.isNaN(at.getTime())) return undefined;
  return new Date(at.getTime() - (utcOffsetHours ?? 0) * 3_600_000);
}

/** A UUID as a rail without dashes writes it (Vodacom), as we write it. */
function dashed(reference: string): string {
  const hex = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i.exec(
    reference,
  );
  return hex === null ? reference : hex.slice(1).join("-").toLowerCase();
}

export function parseStatement(
  file: string,
  rail: Rail,
  currency: CurrencyCode,
  columns: StatementColumns,
): StatementLine[] {
  const [header, ...rows] = parseCsv(file);
  const place = (name: string) => {
    const index = header?.indexOf(name) ?? -1;
    if (index === -1) throw new StatementError(`not a ${rail} statement: no column "${name}"`);
    return index;
  };
  const places = {
    railId: place(columns.railId),
    reference: place(columns.reference),
    amount: place(columns.amount),
    at: place(columns.at),
  };
  return rows.map((row, n) => {
    // By number only: a line can hold a name.
    const wrong = (what: string) =>
      new StatementError(`line ${String(n + 2)} of the ${rail} statement: ${what}`);
    if (row.length !== header?.length) throw wrong("not as many cells as columns");
    const { railId = "", reference = "" } = {
      railId: row[places.railId],
      reference: row[places.reference],
    };
    if (railId === "") throw wrong("no id");
    const ours = dashed(reference);
    const at = time(row[places.at] ?? "", columns.utcOffsetHours);
    if (at === undefined) throw wrong("not a time");
    let amount;
    try {
      amount = parse(row[places.amount] ?? "", currency);
    } catch {
      throw wrong("not an amount");
    }
    if (!isPositive(amount)) throw wrong("not an amount paid out");
    return { railId, reference: ours, amount, at };
  });
}

const HOUR_MS = 3_600_000;

/** When a day of a rail's statements starts and ends, by its clocks. */
export function statementDay(day: string, columns: StatementColumns): [from: Date, to: Date] {
  const midnight = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  if (Number.isNaN(midnight)) throw new StatementError(`not a day: ${day}`);
  const start = midnight - (columns.utcOffsetHours ?? 0) * HOUR_MS;
  return [new Date(start), new Date(start + 24 * HOUR_MS)];
}

/**
 * A statement as the rail writes it, in its own columns and by its clocks:
 * for a sandbox that gives none, made from what it told us (D39).
 */
export function writeStatement(lines: readonly StatementLine[], columns: StatementColumns): string {
  const cell = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
  const offset = columns.utcOffsetHours;
  const time = (at: Date) =>
    offset === undefined
      ? at.toISOString()
      : new Date(at.getTime() + offset * HOUR_MS).toISOString().slice(0, 19).replace("T", " ");
  const rows = [
    [columns.railId, columns.at, columns.amount, columns.reference],
    ...lines.map((line) => [
      line.railId,
      time(line.at),
      toDecimalString(line.amount),
      line.reference,
    ]),
  ];
  return rows.map((row) => `${row.map(cell).join(",")}\r\n`).join("");
}
