import { randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, type JWTPayload } from "jose";
import type { ServiceName, UserPrincipal } from "./principal.ts";
import {
  EDGE,
  MAX_INTERNAL_TOKEN_SECONDS,
  SERVICE_TOKEN_TYPE,
  USER_CONTEXT_TYPE,
} from "./verify.ts";

interface Signing {
  signer: ServiceName;
  privateKey: KeyObject;
  typ: string;
  subject: string;
  audience: ServiceName;
  claims?: JWTPayload;
}

const sign = ({ signer, privateKey, typ, subject, audience, claims = {} }: Signing) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", typ, kid: signer })
    .setIssuer(signer)
    .setSubject(subject)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${String(MAX_INTERNAL_TOKEN_SECONDS)}s`)
    .sign(privateKey);

/**
 * Makes the tokens a service calls others with. Each is for one service and
 * lives for a minute: make a new one for every call.
 */
export function createServiceTokens(options: { service: ServiceName; privateKey: KeyObject }) {
  const { service, privateKey } = options;
  return {
    for: (audience: ServiceName): Promise<string> =>
      sign({ signer: service, privateKey, typ: SERVICE_TOKEN_TYPE, subject: service, audience }),
  };
}

/**
 * Passes a user on to one service, for the gateway only: services check these
 * against the gateway's key and no other. Never made for a user whose own
 * token has not just been checked.
 */
export function createUserContexts(options: { privateKey: KeyObject }) {
  return {
    for: (user: UserPrincipal, audience: ServiceName): Promise<string> =>
      sign({
        signer: EDGE,
        privateKey: options.privateKey,
        typ: USER_CONTEXT_TYPE,
        subject: user.id,
        audience,
        claims: {
          roles: [...user.roles],
          countries: [...user.countries],
          programmes: [...user.programmes],
        },
      }),
  };
}
