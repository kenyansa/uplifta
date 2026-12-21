// Made-up pictures for tests: soft shapes, as a photo of a house or a face has.
import { decode, encode } from "jpeg-js";

export function picture(seed: number, width = 640, height = 480): Buffer {
  const data = Buffer.alloc(width * height * 4);
  const shapes = Array.from({ length: 6 }, (_, n) => {
    const r = Math.sin(seed * 12.9898 + n * 78.233) * 43758.5453;
    const at = r - Math.floor(r);
    return {
      x: at * width,
      y: ((at * 7.13) % 1) * height,
      size: (0.15 + ((at * 3.7) % 1) * 0.3) * width,
      light: ((at * 11.3) % 1) * 255,
    };
  });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let light = 90 + (40 * y) / height;
      for (const shape of shapes) {
        if (Math.hypot(x - shape.x, y - shape.y) < shape.size) light = (light + shape.light) / 2;
      }
      const at = (y * width + x) * 4;
      data[at] = light;
      data[at + 1] = light * 0.9;
      data[at + 2] = light * 0.8;
      data[at + 3] = 255;
    }
  }
  return encode({ data, width, height }, 85).data;
}

/** The same picture, `factor` times smaller and saved again at `quality`. */
export function smaller(jpeg: Buffer, factor: number, quality: number): Buffer {
  const full = decode(jpeg, { useTArray: true, formatAsRGBA: true });
  const width = Math.round(full.width / factor);
  const height = Math.round(full.height / factor);
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (Math.floor(y * factor) * full.width + Math.floor(x * factor)) * 4;
      for (let c = 0; c < 4; c++) data[(y * width + x) * 4 + c] = full.data[from + c] ?? 0;
    }
  }
  return encode({ data, width, height }, quality).data;
}

/** A photo of noise: big, as photos that do not compress well are. */
export function noisy(width: number, height: number, quality = 90): Buffer {
  const data = Buffer.alloc(width * height * 4);
  let state = 12345;
  for (let n = 0; n < data.length; n++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    data[n] = n % 4 === 3 ? 255 : state % 256;
  }
  return encode({ data, width, height }, quality).data;
}
