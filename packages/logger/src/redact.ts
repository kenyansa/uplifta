// Keeps PII and secrets out of logs (CLAUDE.md §5.5: "Logs and events never
// contain PII or secrets; a redaction layer is tested").
//
// Two layers:
//   1. By key, at any depth: a sensitive field's value is replaced entirely.
//   2. By pattern, in every string (messages included): phone numbers, emails,
//      card numbers, distinctive national ID formats and credentials.
//
// The layers are a safety net, not permission: services log vault tokens
// (`phone_token: "tok_phone_..."`), never the raw values. Plain 8-9 digit ID
// numbers (Kenya, Malawi, Botswana) cannot be told apart from other numbers in
// free text, so they are caught by key only.

export const REDACTED = "[REDACTED]";

const MAX_DEPTH = 8;

/** Field names whose values are always sensitive, compared after normalising. */
const EXACT_KEYS = new Set([
  "pan",
  "pin",
  "dob",
  "cvc",
  "cvv",
  "cvc2",
  "nin",
  "nida",
  "omang",
  "gps",
  "lat",
  "lng",
  "lon",
  "latitude",
  "longitude",
  "coordinates",
  "photo",
  "selfie",
  "signature",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "csrftoken",
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "homeaddress",
  "physicaladdress",
  "postaladdress",
]);

/** Endings that make a field sensitive: `beneficiary_phone`, `dbPassword`, `donorEmail`. */
const SENSITIVE_SUFFIXES = [
  "phone",
  "phonenumber",
  "msisdn",
  "mobilenumber",
  "nationalid",
  "nationalidnumber",
  "idnumber",
  "passportnumber",
  "fullname",
  "firstname",
  "lastname",
  "middlename",
  "surname",
  "givenname",
  "familyname",
  "othernames",
  "accountname",
  "holdername",
  "dateofbirth",
  "birthdate",
  "email",
  "emailaddress",
  "cardnumber",
  "password",
  "passphrase",
  "secret",
  "apikey",
  "privatekey",
];

/**
 * True for field names that hold PII or secrets. Case and separators are
 * ignored (`PHONE_NUMBER` = `phoneNumber`). Plain `name` is not sensitive
 * (queues, services, programmes), and `*_token` fields holding vault tokens
 * stay visible on purpose.
 */
export function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    EXACT_KEYS.has(normalised) || SENSITIVE_SUFFIXES.some((suffix) => normalised.endsWith(suffix))
  );
}

function luhnValid(digits: string): boolean {
  let total = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
    double = !double;
  }
  return total % 10 === 0;
}

type Rule = [pattern: RegExp, replace: (match: string, ...groups: string[]) => string];

const label = (kind: string) => () => `[REDACTED:${kind}]`;

/** Applied in order; earlier, more specific rules win. */
const RULES: Rule[] = [
  // Credentials
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, label("secret")],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, (_m, scheme = "") => `${scheme} [REDACTED:secret]`],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|\bwhsec_[A-Za-z0-9]+/g, label("secret")],
  // Email
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, label("email")],
  // National IDs with a distinctive shape: Tanzania NIDA (20 digits), Uganda NIN
  [/\b\d{8}-\d{5}-\d{5}-\d{2}\b|\b\d{20}\b/g, label("national_id")],
  [/\bC[MF][0-9A-Z]{12}\b/g, label("national_id")],
  // Card numbers: 13-19 digits, contiguous or in groups of four, passing Luhn
  [
    /\b\d{13,19}\b|\b\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,4})?\b/g,
    (match) => {
      const digits = match.replace(/[ -]/g, "");
      return digits.length >= 13 && luhnValid(digits) ? "[REDACTED:card]" : match;
    },
  ],
  // Phone numbers: international with +, bare MSISDN for our payout countries,
  // and 10-digit local mobile numbers (KE, UG, TZ, MW), optionally spaced
  [/\+\d(?:[ -]?\d){7,14}\b/g, label("phone")],
  [/\b(?:254|255|256|265|267)\d{7,9}\b/g, label("phone")],
  [/\b0[1-9]\d{2}[ -]?\d{3}[ -]?\d{3}\b/g, label("phone")],
];

/** Replaces PII and credentials found anywhere in a string with a labelled marker. */
export function scrubText(text: string): string {
  let out = text;
  for (const [pattern, replace] of RULES) out = out.replace(pattern, replace);
  return out;
}

/**
 * Returns a JSON-safe copy of `value` with sensitive fields replaced by
 * REDACTED and every string scrubbed. Never modifies its input. Errors become
 * `{ type, message, stack, ... }`, bigints become strings, cycles become
 * "[Circular]" and anything deeper than 8 levels becomes "[Truncated]".
 */
export function redact(value: unknown): unknown {
  return walk(value, 0, new WeakSet());
}

function walk(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubText(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated]";

  ancestors.add(value);
  try {
    if (value instanceof Error) return serialiseError(value, depth, ancestors);
    if (value instanceof Date) return value.toISOString();
    if (ArrayBuffer.isView(value)) return `[Binary ${String(value.byteLength)} bytes]`;
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, ancestors));
    if (value instanceof Set) return [...value].map((item) => walk(item, depth + 1, ancestors));
    const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      const name = String(key);
      out[name] = isSensitiveKey(name) ? REDACTED : walk(item, depth + 1, ancestors);
    }
    return out;
  } finally {
    // Only ancestors count as cycles; the same object twice in siblings is fine.
    ancestors.delete(value);
  }
}

function serialiseError(error: Error, depth: number, ancestors: WeakSet<object>) {
  const out: Record<string, unknown> = {
    type: error.name,
    message: scrubText(error.message),
  };
  if (error.stack !== undefined) out["stack"] = scrubText(error.stack);
  for (const [key, item] of Object.entries(error)) {
    out[key] = isSensitiveKey(key) ? REDACTED : walk(item, depth + 1, ancestors);
  }
  if (error.cause !== undefined) out["cause"] = walk(error.cause, depth + 1, ancestors);
  return out;
}
