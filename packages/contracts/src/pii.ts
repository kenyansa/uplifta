// The one list of field names that hold PII or secrets (CLAUDE.md §5.5).
// @uplifta/logger redacts these keys; event payloads may not contain them.
// Keep it here, in one place, so the two can never disagree.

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

/**
 * Paths of every sensitive key in `value`, at any depth: `["donor.email",
 * "lines[1].card_number"]`. Empty when the value is clean.
 */
export function findSensitiveKeys(value: unknown): string[] {
  const found: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (node: unknown, path: string): void => {
    if (node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((item, i) => {
        visit(item, `${path}[${String(i)}]`);
      });
      return;
    }
    for (const [key, item] of Object.entries(node)) {
      const child = path === "" ? key : `${path}.${key}`;
      if (isSensitiveKey(key)) found.push(child);
      else visit(item, child);
    }
  };
  visit(value, "");
  return found;
}
