// Encrypts one value with a data key of its own (AES-256-GCM).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const NONCE = 12;
const TAG = 16;

export const newDataKey = (): Buffer => randomBytes(32);

/** `boundTo` is what the bytes belong to: opened as anything else, they fail. */
export function sealBytes(bytes: Buffer, key: Buffer, boundTo: string): Buffer {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(boundTo));
  const sealed = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
}

export function openBytes(sealed: Buffer, key: Buffer, boundTo: string): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, NONCE), {
    authTagLength: TAG,
  });
  decipher.setAAD(Buffer.from(boundTo));
  decipher.setAuthTag(sealed.subarray(NONCE, NONCE + TAG));
  return Buffer.concat([decipher.update(sealed.subarray(NONCE + TAG)), decipher.final()]);
}

export const seal = (value: string, key: Buffer, boundTo: string): Buffer =>
  sealBytes(Buffer.from(value, "utf8"), key, boundTo);

export const open = (bytes: Buffer, key: Buffer, boundTo: string): string =>
  openBytes(bytes, key, boundTo).toString("utf8");
