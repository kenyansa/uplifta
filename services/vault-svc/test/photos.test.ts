import { encode } from "jpeg-js";
import { describe, expect, it } from "vitest";
import { SAME_PHOTO_BITS, bitsApart, photoHash } from "../src/photos.ts";
import { picture, smaller } from "./pictures.ts";

describe("a photo's hash", () => {
  it("is the same for the same photo, made smaller and saved again", () => {
    for (const seed of [1, 2, 3]) {
      const photo = picture(seed);
      const a = photoHash(photo) ?? 0n;
      for (const again of [smaller(photo, 2.5, 50), smaller(photo, 1.5, 30)]) {
        expect(bitsApart(a, photoHash(again) ?? -1n)).toBeLessThanOrEqual(SAME_PHOTO_BITS);
      }
    }
  });

  it("tells different photos apart", () => {
    const hashes = Array.from({ length: 12 }, (_, n) => photoHash(picture(n + 10)) ?? 0n);
    for (const [n, a] of hashes.entries()) {
      for (const b of hashes.slice(n + 1)) {
        expect(bitsApart(a, b)).toBeGreaterThan(SAME_PHOTO_BITS);
      }
    }
  });

  it("is nothing for what is not a JPEG", () => {
    expect(photoHash(Buffer.from("not a photo at all"))).toBeUndefined();
    expect(photoHash(Buffer.alloc(0))).toBeUndefined();
  });

  it("refuses a picture far bigger than a phone makes", () => {
    const width = 3000;
    const height = 2000;
    const big = encode({ data: Buffer.alloc(width * height * 4, 128), width, height }, 10);
    expect(photoHash(big.data)).toBeUndefined();
  });

  it("counts the bits apart", () => {
    expect(bitsApart(0n, -1n)).toBe(64);
    expect(bitsApart(5n, 6n)).toBe(2);
  });
});
