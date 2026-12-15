import { randomUUID, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import type { ServiceName } from "./principal.ts";
import { MAX_SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE } from "./verify.ts";

/**
 * Makes the tokens a service calls others with. Each is for one service and
 * lives for a minute: make a new one for every call.
 */
export function createServiceTokens(options: { service: ServiceName; privateKey: KeyObject }) {
  const { service, privateKey } = options;
  return {
    for: (audience: ServiceName): Promise<string> =>
      new SignJWT()
        .setProtectedHeader({ alg: "EdDSA", typ: SERVICE_TOKEN_TYPE, kid: service })
        .setIssuer(service)
        .setSubject(service)
        .setAudience(audience)
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime(`${String(MAX_SERVICE_TOKEN_SECONDS)}s`)
        .sign(privateKey),
  };
}
