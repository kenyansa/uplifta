/**
 * A UUIDv7, as our services want their records' ids (RFC 9562). The one in
 * packages/contracts needs Node.
 */
export function newId(now = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const time = now.toString(16).padStart(12, "0");
  const variant = "89ab"[(bytes[8] ?? 0) % 4] ?? "8";
  return [
    time.slice(0, 8),
    time.slice(8),
    `7${random.slice(0, 3)}`,
    `${variant}${random.slice(3, 6)}`,
    random.slice(20),
  ].join("-");
}

/** The end of an id, which differs; ids made close together begin the same. */
export const shortId = (id: string): string => id.slice(-8);
