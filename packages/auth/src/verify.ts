// Turns a bearer token into a principal, or refuses it (ADR-0006). There are
// three kinds. A user's access token is good only at the gateway, which checks
// it and passes a user context on. Services accept that context, and other
// services' own tokens. The type decides which rules apply, so none of them
// can pass as another.
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { z } from "zod";
import { AuthError } from "./errors.ts";
import { publicKeyOf, type ServicePublicKeys } from "./keys.ts";
import {
  ROLES,
  isServiceName,
  isStaffRole,
  type Principal,
  type Role,
  type ServiceName,
  type UserPrincipal,
} from "./principal.ts";

/** The audience of every user token, whichever app the user signed in to. */
export const USER_AUDIENCE = "uplifta-api";
/** RFC 9068: an access token, so an ID token is never mistaken for one. */
export const USER_TOKEN_TYPE = "at+jwt";
export const SERVICE_TOKEN_TYPE = "uplifta-service+jwt";
/** A user the gateway has checked, passed on to one service. */
export const USER_CONTEXT_TYPE = "uplifta-user-context+jwt";
/** A donor who followed a link we emailed them (ADR-0008). Not from the identity provider. */
export const DONOR_TOKEN_TYPE = "uplifta-donor+jwt";
/** The only service that signs donors in, and it can sign in nobody else. */
export const DONOR_SIGN_IN: ServiceName = "signin-svc";
/** One that claims to live longer is refused. */
export const MAX_DONOR_TOKEN_SECONDS = 300;
/** The only service that may speak for users. */
export const EDGE: ServiceName = "api-gateway";
/** Internal tokens are made for one call. One that claims to live longer is refused. */
export const MAX_INTERNAL_TOKEN_SECONDS = 60;
const CLOCK_TOLERANCE_SECONDS = 5;

/** Checks a token and says who sent it. Rejects with an AuthError. */
export type Authenticate = (token: string) => Promise<Principal>;

const contextClaims = z.object({
  sub: z.string().min(1).max(200),
  roles: z.array(z.string()).default([]),
  countries: z.array(z.string()).default([]),
  programmes: z.array(z.string()).default([]),
});
const userClaims = contextClaims.extend({
  /** How they signed in (RFC 8176). */
  amr: z.array(z.string()).default([]),
});

const isRole = (role: string): role is Role => (ROLES as readonly string[]).includes(role);

function claimsOf<T>(schema: z.ZodType<T>, payload: JWTPayload): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new AuthError("invalid_token", "the token's claims are malformed");
  return parsed.data;
}

function toUser({ sub, roles, countries, programmes }: z.output<typeof contextClaims>) {
  // The provider has roles of its own, which mean nothing here.
  return { type: "user", id: sub, roles: roles.filter(isRole), countries, programmes } as const;
}

function refusal(error: unknown): AuthError {
  if (error instanceof AuthError) return error;
  if (error instanceof errors.JWTExpired) {
    return new AuthError("token_expired", "the token has expired", { cause: error });
  }
  const unreachable =
    !(error instanceof errors.JOSEError) ||
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    // jose's plain JOSEError: the key server answered, but not with keys.
    error.code === "ERR_JOSE_GENERIC";
  return unreachable
    ? new AuthError("auth_unavailable", "could not get the keys to check a token", { cause: error })
    : new AuthError("invalid_token", error.message, { cause: error });
}

/** Runs a check on a token's header and body; every way it can fail becomes an AuthError. */
async function checked<T extends Principal>(
  token: string,
  check: (header: { typ?: string; kid?: string }) => Promise<T>,
): Promise<T> {
  let header: { typ?: string; kid?: string };
  try {
    header = decodeProtectedHeader(token);
  } catch (error) {
    throw new AuthError("invalid_token", "not a JWT", { cause: error });
  }
  try {
    return await check(header);
  } catch (error) {
    throw refusal(error);
  }
}

export interface EdgeAuthenticatorOptions {
  /** The identity provider, exactly as it writes itself in `iss`. */
  issuer: string;
  /** Where its public keys are, or the keys themselves. */
  userKeys: URL | JWTVerifyGetKey;
  /** For the tokens of donors who signed in by email. */
  serviceKeys: ServicePublicKeys;
}

/** For the gateway: accepts users' access tokens, and nothing else. */
export function createEdgeAuthenticator(
  options: EdgeAuthenticatorOptions,
): (token: string) => Promise<UserPrincipal> {
  const userKeys =
    options.userKeys instanceof URL ? createRemoteJWKSet(options.userKeys) : options.userKeys;
  return (token) =>
    checked(token, async ({ typ }) => {
      if (typ === DONOR_TOKEN_TYPE) {
        const key = publicKeyOf(options.serviceKeys, DONOR_SIGN_IN);
        const { payload } = await jwtVerify(token, key, {
          algorithms: ["EdDSA"],
          typ: DONOR_TOKEN_TYPE,
          issuer: DONOR_SIGN_IN,
          audience: USER_AUDIENCE,
          requiredClaims: ["sub", "iat", "exp"],
          maxTokenAge: MAX_DONOR_TOKEN_SECONDS,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        });
        // A donor, whatever else the token says: an emailed link is not enough
        // for staff, and this key must never open more than a donor's gifts.
        const { sub } = claimsOf(contextClaims.pick({ sub: true }), payload);
        return { type: "user", id: sub, roles: ["donor"], countries: [], programmes: [] };
      }
      if (typ !== USER_TOKEN_TYPE) {
        throw new AuthError("invalid_token", "not a user's access token");
      }
      const { payload } = await jwtVerify(token, userKeys, {
        algorithms: ["RS256"],
        typ: USER_TOKEN_TYPE,
        issuer: options.issuer,
        audience: USER_AUDIENCE,
        requiredClaims: ["sub", "iat", "exp"],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      const claims = claimsOf(userClaims, payload);
      const user = toUser(claims);
      // The provider asks staff for the second factor. Checked here as well, so
      // a mistake in its settings cannot let a password alone through.
      if (user.roles.some(isStaffRole) && !claims.amr.includes("otp")) {
        throw new AuthError("mfa_required", "a staff token without a second factor");
      }
      return user;
    });
}

export interface AuthenticatorOptions {
  /** The service doing the checking: tokens must be addressed to it. */
  service: ServiceName;
  serviceKeys: ServicePublicKeys;
}

/** For services: accepts user contexts from the gateway, and other services' tokens. */
export function createAuthenticator({ service, serviceKeys }: AuthenticatorOptions): Authenticate {
  const verify = async (token: string, typ: string, signer: ServiceName, subject?: string) => {
    const { payload } = await jwtVerify(token, publicKeyOf(serviceKeys, signer), {
      algorithms: ["EdDSA"],
      typ,
      issuer: signer,
      audience: service,
      ...(subject === undefined ? {} : { subject }),
      requiredClaims: ["sub", "iat", "exp"],
      // Also bounds a token that gives itself a longer life.
      maxTokenAge: MAX_INTERNAL_TOKEN_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    return payload;
  };

  return (token) =>
    checked<Principal>(token, async ({ typ, kid }) => {
      if (typ === USER_CONTEXT_TYPE) {
        // Always the gateway's key, whatever the token says about its sender.
        return toUser(claimsOf(contextClaims, await verify(token, USER_CONTEXT_TYPE, EDGE)));
      }
      if (typ === SERVICE_TOKEN_TYPE) {
        // The key is found by the sender's name, and the sender must then be
        // that name: a service can sign only as itself.
        if (kid === undefined || !isServiceName(kid)) {
          throw new AuthError("invalid_token", "the service token names no known service");
        }
        await verify(token, SERVICE_TOKEN_TYPE, kid, kid);
        return { type: "service", id: kid };
      }
      throw new AuthError("invalid_token", "neither a user context nor a service token");
    });
}
