// A fingerprint of a photo that survives making it smaller or saving it again
// (§9.4): the same photo used for two families is the same here. It is a
// difference hash, 64 bits: is each of 9 × 8 grey patches lighter than the one
// to its right? It says nothing about a face, and never leaves the vault.
import { decode } from "jpeg-js";

/** Phones make photos at most 1,280 pixels long. Anything far bigger is refused. */
const MAX_MEGAPIXELS = 4;
const MAX_MEMORY_MB = 64;
/** Of 64 bits, at most this many different: the same photo. Others differ by 20 and more. */
export const SAME_PHOTO_BITS = 8;

/** Undefined: not a JPEG we can read. */
export function photoHash(jpeg: Buffer): bigint | undefined {
  let image: { width: number; height: number; data: Uint8Array };
  try {
    image = decode(jpeg, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: MAX_MEGAPIXELS,
      maxMemoryUsageInMB: MAX_MEMORY_MB,
    });
  } catch {
    return undefined;
  }
  const { width, height, data } = image;
  if (width < 9 || height < 8) return undefined;
  const columns = 9;
  const rows = 8;
  const grey = new Float64Array(columns * rows);
  const counts = new Uint32Array(columns * rows);
  // Each patch is the average of all pixels in it, so no detail decides.
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x++) {
      const column = Math.min(columns - 1, Math.floor((x * columns) / width));
      const at = (y * width + x) * 4;
      const light =
        0.299 * (data[at] ?? 0) + 0.587 * (data[at + 1] ?? 0) + 0.114 * (data[at + 2] ?? 0);
      grey[row * columns + column] = (grey[row * columns + column] ?? 0) + light;
      counts[row * columns + column] = (counts[row * columns + column] ?? 0) + 1;
    }
  }
  const patch = (n: number) => (grey[n] ?? 0) / Math.max(1, counts[n] ?? 0);
  let hash = 0n;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns - 1; column++) {
      const n = row * columns + column;
      hash = (hash << 1n) | (patch(n) > patch(n + 1) ? 1n : 0n);
    }
  }
  // As Postgres keeps a bigint: signed.
  return BigInt.asIntN(64, hash);
}

/** How many of the 64 bits differ. */
export function bitsApart(a: bigint, b: bigint): number {
  let rest = BigInt.asUintN(64, a ^ b);
  let count = 0;
  while (rest > 0n) {
    count += Number(rest & 1n);
    rest >>= 1n;
  }
  return count;
}
