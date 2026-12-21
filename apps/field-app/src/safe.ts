// The only place where anything is kept on the phone (§9.3). Every record,
// draft, photo and recording is encrypted with a random key, and that key with
// one made from the officer's PIN. Wrong too often, and all of it is gone.
import { Dexie, type Table } from "dexie";

/** Wrong PINs, one after the other, until the phone is wiped. */
export const TRIES = 10;
/** Six digits are few, so each guess is made slow: what OWASP advises for SHA-256. */
const ITERATIONS = 600_000;
export const isPin = (typed: string): boolean => /^\d{6,12}$/.test(typed);

interface Device {
  id: "device";
  salt: Uint8Array<ArrayBuffer>;
  iterations: number;
  iv: Uint8Array<ArrayBuffer>;
  wrappedKey: ArrayBuffer;
  /** Counted before a PIN is looked at, so that closing the app wins no more tries. */
  tries: number;
}
/** The key says what it is, `record:<id>`, and nothing about whom. */
interface Sealed {
  key: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const db = new Dexie("uplifta-field") as Dexie & {
  device: Table<Device, string>;
  sealed: Table<Sealed, string>;
};
db.version(1).stores({ device: "id", sealed: "key" });

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function keyOf(pin: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const typed = await crypto.subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    typed,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

/** Everything on the phone, as long as it is unlocked. */
export class Safe {
  readonly #key: CryptoKey;
  constructor(key: CryptoKey) {
    this.#key = key;
  }

  // Bound to its place: one sealed thing cannot be put where another was.
  async #seal(key: string, bytes: Uint8Array<ArrayBuffer> | ArrayBuffer): Promise<Sealed> {
    const iv = random(12);
    const how = { name: "AES-GCM", iv, additionalData: encoder.encode(key) };
    return { key, iv, data: await crypto.subtle.encrypt(how, this.#key, bytes) };
  }
  async #open({ key, iv, data }: Sealed): Promise<ArrayBuffer> {
    const how = { name: "AES-GCM", iv, additionalData: encoder.encode(key) };
    return crypto.subtle.decrypt(how, this.#key, data);
  }

  /** Keeps it, and drops what it replaces, or does neither. */
  async put(key: string, value: object, instead: readonly string[] = []): Promise<void> {
    const sealed = await this.#seal(key, encoder.encode(JSON.stringify(value)));
    await db.transaction("rw", db.sealed, async () => {
      await db.sealed.put(sealed);
      await db.sealed.bulkDelete([...instead]);
    });
  }
  async get(key: string): Promise<unknown> {
    const sealed = await db.sealed.get(key);
    if (sealed === undefined) return undefined;
    return JSON.parse(decoder.decode(await this.#open(sealed)));
  }
  /** All whose key begins with this, the oldest first. */
  async all(prefix: string): Promise<unknown[]> {
    const found = await db.sealed.where("key").startsWith(prefix).sortBy("key");
    return Promise.all(
      found.map(async (sealed) => JSON.parse(decoder.decode(await this.#open(sealed))) as unknown),
    );
  }
  /** Keeps them all, and drops what they replace, or does none of it. */
  async putAll(
    entries: readonly (readonly [string, object])[],
    instead: readonly string[] = [],
  ): Promise<void> {
    const sealed = await Promise.all(
      entries.map(([key, value]) => this.#seal(key, encoder.encode(JSON.stringify(value)))),
    );
    await db.transaction("rw", db.sealed, async () => {
      await db.sealed.bulkDelete([...instead]);
      await db.sealed.bulkPut(sealed);
    });
  }
  async putBytes(key: string, bytes: ArrayBuffer): Promise<void> {
    await db.sealed.put(await this.#seal(key, bytes));
  }
  async getBytes(key: string): Promise<ArrayBuffer | undefined> {
    const sealed = await db.sealed.get(key);
    return sealed === undefined ? undefined : this.#open(sealed);
  }
  async remove(keys: readonly string[]): Promise<void> {
    await db.sealed.bulkDelete([...keys]);
  }
}

export const isSetUp = async (): Promise<boolean> => (await db.device.count()) > 0;
/** How many changes wait to be sent. Can be told while the phone is locked: keys only. */
export const countRecords = (): Promise<number> =>
  db.sealed.where("key").startsWith("out:").count();

/** A new, empty store under this PIN. */
export async function setUp(pin: string): Promise<Safe> {
  const salt = random(16);
  const iv = random(12);
  const pinKey = await keyOf(pin, salt, ITERATIONS);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  const wrappedKey = await crypto.subtle.wrapKey("raw", key, pinKey, { name: "AES-GCM", iv });
  await db.transaction("rw", db.device, db.sealed, async () => {
    await db.sealed.clear();
    // `add`: another tab that was first has the key to what is there.
    await db.device.add({ id: "device", salt, iterations: ITERATIONS, iv, wrappedKey, tries: 0 });
  });
  // Or the browser may throw it all away when the phone gets full.
  await navigator.storage.persist().catch(() => false);
  return unwrap(wrappedKey, pinKey, iv);
}

const unwrap = async (wrapped: ArrayBuffer, pinKey: CryptoKey, iv: Uint8Array<ArrayBuffer>) =>
  new Safe(
    // Not extractable: no script can read the key itself.
    await crypto.subtle.unwrapKey(
      "raw",
      wrapped,
      pinKey,
      { name: "AES-GCM", iv },
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    ),
  );

/** The store, or how many tries are left. At none, nothing is left either. */
export async function unlock(pin: string): Promise<Safe | { left: number }> {
  const device = await db.transaction("rw", db.device, async () => {
    const found = await db.device.get("device");
    if (found === undefined) return undefined;
    const counted = { ...found, tries: found.tries + 1 };
    await db.device.put(counted);
    return counted;
  });
  if (device === undefined) return { left: 0 };
  if (device.tries <= TRIES) {
    const pinKey = await keyOf(pin, device.salt, device.iterations);
    try {
      const safe = await unwrap(device.wrappedKey, pinKey, device.iv);
      await db.device.update("device", { tries: 0 });
      return safe;
    } catch (error) {
      // What AES-GCM says when the key is not the right one.
      if (!(error instanceof DOMException && error.name === "OperationError")) throw error;
    }
  }
  const left = Math.max(0, TRIES - device.tries);
  if (left === 0) await wipe();
  return { left };
}

/** Everything on this phone, for good. */
export async function wipe(): Promise<void> {
  await db.delete();
  await db.open();
}
