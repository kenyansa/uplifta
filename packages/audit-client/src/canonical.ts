import { createHash } from "node:crypto";

/**
 * One text for one value, whatever order its keys were written in, so equal
 * records always have equal hashes (the key order of RFC 8785). Amounts
 * (bigint) and dates become strings; undefined fields are left out, as in
 * JSON. Anything without one exact form, such as a fraction, is refused.
 */
export function canonicalJson(value: unknown): string {
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "bigint":
      return `"${value.toString()}"`;
    case "number":
      if (Number.isSafeInteger(value)) return JSON.stringify(value);
      throw new TypeError("Cannot hash a number that is not a safe whole number; use a string");
    case "object":
      break;
    case "undefined":
    case "function":
    case "symbol":
      throw new TypeError(`Cannot hash a ${typeof value}`);
  }
  if (value === null) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Cannot hash this kind of object; pass plain data");
  }
  const fields = Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`);
  return `{${fields.join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
