import { randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, type JWTPayload } from "jose";
import type { ServiceName, UserPrincipal } from "./principal.ts";
import {
  DONOR_SIGN_IN,
  DONOR_TOKEN_TYPE,
  EDGE,
  MAX_DONOR_TOKEN_SECONDS,
  MAX_INTERNAL_TOKEN_SECONDS,
  SERVICE_TOKEN_TYPE,
  USER_AUDIENCE,
  USER_CONTEXT_TYPE,
} from "./verify.ts";

interface Signing {
  signer: ServiceName;
  privateKey: KeyObject;
  typ: string;
  subject: string;
  audience: string;
  claims?: JWTPayload;
  seconds?: number;
}

const sign = ({
  signer,
  privateKey,
  typ,
  subject,
  audience,
  claims = {},
  seconds = MAX_INTERNAL_TOKEN_SECONDS,
}: Signing) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", typ, kid: signer })
    .setIssuer(signer)
    .setSubject(subject)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${String(seconds)}s`)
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

/** Signs donors in, for signin-svc only: the gateway takes them from no other. */
export function createDonorTokens(options: { privateKey: KeyObject }) {
  return {
    for: (donorId: string): Promise<string> =>
      sign({
        signer: DONOR_SIGN_IN,
        privateKey: options.privateKey,
        typ: DONOR_TOKEN_TYPE,
        subject: donorId,
        audience: USER_AUDIENCE,
        seconds: MAX_DONOR_TOKEN_SECONDS,
      }),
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
