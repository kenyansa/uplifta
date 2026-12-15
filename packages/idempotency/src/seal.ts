// What the store keeps is sealed with the sender's key, which it does not
// keep. Responses can hold personal data, and a hash of a request would give
// away a phone number in it (there are few enough to try them all).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

/** A UUID is best. Too short a key could be guessed, or used twice by accident. */
export const isIdempotencyKey = (key: string): boolean => /^[A-Za-z0-9._:-]{16,128}$/.test(key);

export const hashKey = (key: string): Buffer => createHash("sha256").update(key).digest();

/** Each part is preceded by its length, so moving a byte between parts shows. */
export function hashRequest(key: string, parts: readonly (string | Uint8Array)[]): Buffer {
  const hmac = createHmac("sha256", key);
  for (const part of parts) {
    const bytes = Buffer.from(part);
    hmac.update(`${String(bytes.length)}:`).update(bytes);
  }
  return hmac.digest();
}

const SALT = 16;
const IV = 12;
const TAG = 16;
const cipherKey = (key: string, salt: Uint8Array) =>
  Buffer.from(hkdfSync("sha256", key, salt, "uplifta idempotent response", 32));

export function seal(key: string, text: string): Buffer {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(key, salt), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([salt, iv, cipher.getAuthTag(), body]);
}

export function open(key: string, sealed: Buffer): string {
  const iv = sealed.subarray(SALT, SALT + IV);
  const decipher = createDecipheriv("aes-256-gcm", cipherKey(key, sealed.subarray(0, SALT)), iv, {
    authTagLength: TAG,
  });
  decipher.setAuthTag(sealed.subarray(SALT + IV, SALT + IV + TAG));
  const body = sealed.subarray(SALT + IV + TAG);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
