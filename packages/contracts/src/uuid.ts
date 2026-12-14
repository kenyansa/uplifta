import { randomBytes } from "node:crypto";

// UUIDv7 (RFC 9562 §5.7): 48-bit Unix time in milliseconds, then randomness.
// IDs sort by creation time, which keeps Kafka keys and B-tree indexes local.
//
// Within one process they are strictly increasing (RFC 9562 §6.2, method 1):
// the 12 `rand_a` bits are a counter, re-seeded randomly each new millisecond
// and incremented within one; if it overflows, the time borrows the next
// millisecond rather than going backwards.

const COUNTER_MAX = 0xfff;
let lastTime = -1;
let counter = 0;

function hex(value: number, width: number): string {
  return value.toString(16).padStart(width, "0");
}

/** A new UUIDv7. Pass `at` to build one for a given time (tests, backfills). */
export function uuidV7(at?: Date): string {
  let time: number;
  if (at !== undefined) {
    time = at.getTime();
    counter = randomBytes(2).readUInt16BE(0) & 0x7ff;
  } else {
    const now = Date.now();
    if (now > lastTime) {
      lastTime = now;
      // Start in the lower half so a burst has room to count up.
      counter = randomBytes(2).readUInt16BE(0) & 0x7ff;
    } else {
      counter += 1;
      if (counter > COUNTER_MAX) {
        lastTime += 1;
        counter = 0;
      }
    }
    time = lastTime;
  }

  const random = randomBytes(8);
  random[0] = ((random[0] ?? 0) & 0x3f) | 0x80; // variant 10xx
  const timeHex = hex(time, 12);
  const randHex = random.toString("hex");
  return [
    timeHex.slice(0, 8),
    timeHex.slice(8, 12),
    `7${hex(counter, 3)}`,
    randHex.slice(0, 4),
    randHex.slice(4, 16),
  ].join("-");
}

/** A lower-case UUIDv7 with the RFC 9562 variant. */
export const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True for a lower-case UUIDv7 with the RFC 9562 variant. */
export function isUuidV7(value: string): boolean {
  return UUID_V7_PATTERN.test(value);
}

/** The creation time encoded in a UUIDv7. */
export function uuidV7Time(id: string): Date {
  return new Date(parseInt(id.replace(/-/g, "").slice(0, 12), 16));
}
