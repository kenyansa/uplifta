// The services' signing keys: one Ed25519 pair each. A service holds its own
// private key and everyone's public keys, so it can prove who it is and
// cannot pass as another. Keys travel in environment variables as base64 DER.
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { AuthError } from "./errors.ts";
import { isServiceName, type ServiceName } from "./principal.ts";

export type ServicePublicKeys = ReadonlyMap<ServiceName, KeyObject>;

export function publicKeyOf(keys: ServicePublicKeys, service: ServiceName): KeyObject {
  const key = keys.get(service);
  if (key === undefined) throw new AuthError("invalid_token", `no public key for ${service}`);
  return key;
}

/** A new private key, as text for an environment variable. */
export function generateServiceKey(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
}

/** Errors never show the text: it is, or may be, a secret. */
export function parsePrivateKey(text: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(text, "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("a service's private key cannot be read");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("a service's key must be Ed25519");
  return key;
}

/** `payout-svc:<key>,recon-svc:<key>`, from each service's private key. */
export function formatPublicKeys(privateKeys: Iterable<readonly [ServiceName, string]>): string {
  return Array.from(privateKeys, ([service, text]) => {
    const key = createPublicKey(parsePrivateKey(text));
    return `${service}:${key.export({ format: "der", type: "spki" }).toString("base64")}`;
  }).join(",");
}

export function parsePublicKeys(text: string): ServicePublicKeys {
  const keys = new Map<ServiceName, KeyObject>();
  for (const entry of text.split(",")) {
    const [service = "", encoded = ""] = entry.trim().split(":");
    if (!isServiceName(service) || keys.has(service)) {
      throw new Error("the services' public keys must name each service once");
    }
    let key: KeyObject;
    try {
      key = createPublicKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "spki" });
    } catch {
      throw new Error(`the public key of ${service} cannot be read`);
    }
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error(`the key of ${service} is not Ed25519`);
    keys.set(service, key);
  }
  return keys;
}
