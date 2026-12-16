// Encrypts single values, such as a donor's email address, before a service
// stores them. Beneficiaries' data is not for this: it goes to vault-svc (§5.5).
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

export interface Sealer {
  /** Different every time, so equal values cannot be seen to be equal. */
  seal(value: string): string;
  /** Throws if the value was changed, or sealed with another key or for another purpose. */
  open(sealed: string): string;
  /** The same for the same value: finds it without opening anything. */
  index(value: string): string;
}

/** `key` is at least 32 characters of random text. `purpose` keeps its uses apart. */
export function createSealer(key: string, purpose: string): Sealer {
  if (key.length < 32) throw new Error("a sealing key needs at least 32 characters");
  const derive = (use: string) =>
    Buffer.from(hkdfSync("sha256", key, "uplifta", `${purpose}:${use}`, 32));
  const [sealing, indexing] = [derive("seal"), derive("index")];
  return {
    seal(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", sealing, nonce);
      const sealed = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url");
    },
    open(text) {
      const bytes = Buffer.from(text, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", sealing, bytes.subarray(0, 12), {
        authTagLength: 16,
      });
      decipher.setAuthTag(bytes.subarray(12, 28));
      return decipher.update(bytes.subarray(28), undefined, "utf8") + decipher.final("utf8");
    },
    index: (value) => createHmac("sha256", indexing).update(value).digest("base64url"),
  };
}

/** Reads a sealing key from the environment. Errors name the variable, never its value. */
export function sealerFrom(variable: string, purpose: string, env = process.env): Sealer {
  const key = env[variable]?.trim() ?? "";
  if (key === "")
    throw new Error(`Missing environment: ${variable} (npm run infra:up fills in .env)`);
  return createSealer(key, purpose);
}
