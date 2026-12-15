// Turns a bearer token into a principal, or refuses it. There are two kinds
// of token, and neither can pass as the other: they differ in type, signing
// algorithm, issuer and audience, and the type decides which rules apply.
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
  type ServicePrincipal,
  type UserPrincipal,
} from "./principal.ts";

/** The audience of every user token, whichever app the user signed in to. */
export const USER_AUDIENCE = "uplifta-api";
/** RFC 9068: an access token, so an ID token is never mistaken for one. */
export const USER_TOKEN_TYPE = "at+jwt";
export const SERVICE_TOKEN_TYPE = "uplifta-service+jwt";
/** Service tokens are made for one call. One that claims to live longer is refused. */
export const MAX_SERVICE_TOKEN_SECONDS = 60;
const CLOCK_TOLERANCE_SECONDS = 5;

/** Checks a token and says who sent it. Rejects with an AuthError. */
export type Authenticate = (token: string) => Promise<Principal>;

export interface AuthenticatorOptions {
  /** The service doing the checking: service tokens must be addressed to it. */
  service: ServiceName;
  /** The identity provider, exactly as it writes itself in `iss`. */
  issuer: string;
  /** Where its public keys are, or the keys themselves. */
  userKeys: URL | JWTVerifyGetKey;
  serviceKeys: ServicePublicKeys;
}

const userClaims = z.object({
  sub: z.string().min(1).max(200),
  roles: z.array(z.string()).default([]),
  countries: z.array(z.string()).default([]),
  programmes: z.array(z.string()).default([]),
  /** How they signed in (RFC 8176). */
  amr: z.array(z.string()).default([]),
});

const isRole = (role: string): role is Role => (ROLES as readonly string[]).includes(role);

function toUser(payload: JWTPayload): UserPrincipal {
  const parsed = userClaims.safeParse(payload);
  if (!parsed.success)
    throw new AuthError("invalid_token", "the user token's claims are malformed");
  const { sub, countries, programmes, amr } = parsed.data;
  // The provider has roles of its own, which mean nothing here.
  const roles = parsed.data.roles.filter(isRole);
  // The provider asks staff for the second factor. Checked here as well, so a
  // mistake in its settings cannot let a password alone through.
  if (roles.some(isStaffRole) && !amr.includes("otp")) {
    throw new AuthError("mfa_required", "a staff token without a second factor");
  }
  return { type: "user", id: sub, roles, countries, programmes };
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

export function createAuthenticator(options: AuthenticatorOptions): Authenticate {
  const { service, issuer, serviceKeys } = options;
  const userKeys =
    options.userKeys instanceof URL ? createRemoteJWKSet(options.userKeys) : options.userKeys;

  async function verifyUser(token: string): Promise<UserPrincipal> {
    const { payload } = await jwtVerify(token, userKeys, {
      algorithms: ["RS256"],
      typ: USER_TOKEN_TYPE,
      issuer,
      audience: USER_AUDIENCE,
      requiredClaims: ["sub", "iat", "exp"],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    return toUser(payload);
  }

  async function verifyService(token: string, kid: string | undefined): Promise<ServicePrincipal> {
    // The key is found by the sender's name, and the sender must then be that
    // name: a service can sign only as itself.
    if (kid === undefined || !isServiceName(kid)) {
      throw new AuthError("invalid_token", "the service token names no known service");
    }
    await jwtVerify(token, publicKeyOf(serviceKeys, kid), {
      algorithms: ["EdDSA"],
      typ: SERVICE_TOKEN_TYPE,
      issuer: kid,
      subject: kid,
      audience: service,
      requiredClaims: ["iat", "exp"],
      // Also bounds a token that gives itself a longer life.
      maxTokenAge: MAX_SERVICE_TOKEN_SECONDS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
    return { type: "service", id: kid };
  }

  return async (token) => {
    try {
      const { typ, kid } = decodeProtectedHeader(token);
      if (typ === SERVICE_TOKEN_TYPE) return await verifyService(token, kid);
      if (typ === USER_TOKEN_TYPE) return await verifyUser(token);
      throw new AuthError("invalid_token", "neither a user's access token nor a service token");
    } catch (error) {
      // decodeProtectedHeader throws a plain TypeError for what is not a JWT.
      if (
        error instanceof TypeError &&
        error.message === "Invalid Token or Protected Header formatting"
      ) {
        throw new AuthError("invalid_token", "not a JWT", { cause: error });
      }
      throw refusal(error);
    }
  };
}
