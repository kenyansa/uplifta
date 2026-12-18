// Photos made small, for phones with little room and networks with little
// speed. Drawing a photo anew also leaves behind where and when it was taken.
const LONGEST_SIDE = 1280;
const QUALITY = 0.7;

export const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob === null) reject(new Error("the picture could not be made"));
        else resolve(blob);
      },
      type,
      quality,
    );
  });

export async function shrink(photo: Blob): Promise<Blob> {
  const image = await createImageBitmap(photo);
  try {
    const scale = Math.min(1, LONGEST_SIDE / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await toBlob(canvas, "image/jpeg", QUALITY);
  } finally {
    image.close();
  }
}

export async function sha256(bytes: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where the phone is. Works without a network, but then takes its time. */
export const findPlace = (): Promise<{ gps: string; accuracy: number }> =>
  new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        resolve({
          gps: `${coords.latitude.toFixed(6)},${coords.longitude.toFixed(6)}`,
          accuracy: Math.round(coords.accuracy),
        });
      },
      () => {
        reject(new Error("no place"));
      },
      { enableHighAccuracy: true, timeout: 90_000, maximumAge: 0 },
    );
  });
