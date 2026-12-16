// For tests only: an identity provider and service keys of their own, checked
// by the real authenticator. Tests send real tokens; nothing is mocked out.
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet } from "jose";
import { formatPublicKeys, generateServiceKey, parsePrivateKey, parsePublicKeys } from "./keys.ts";
import { ROLES, SERVICE_NAMES, isStaffRole, type Role, type ServiceName } from "./principal.ts";
import { createDonorTokens, createServiceTokens, createUserContexts } from "./service-token.ts";
import {
  DONOR_SIGN_IN,
  EDGE,
  USER_AUDIENCE,
  USER_TOKEN_TYPE,
  createAuthenticator,
  createEdgeAuthenticator,
} from "./verify.ts";

export interface TestUser {
  id?: string;
  roles: readonly Role[];
  countries?: readonly string[];
  programmes?: readonly string[];
  /** Anything else the token should say, or say instead. */
  claims?: Record<string, unknown>;
}

export async function createTestAuth(issuer = "https://id.uplifta.test/realms/uplifta") {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks: JSONWebKeySet = {
    keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "RS256" }],
  };
  const serviceKeys = new Map(SERVICE_NAMES.map((name) => [name, generateServiceKey()] as const));
  const publicKeys = formatPublicKeys(serviceKeys);

  return {
    issuer,
    jwks,
    publicKeys,
    /** The real check, as `service` would run it. */
    authenticatorOf: (service: ServiceName) =>
      createAuthenticator({ service, serviceKeys: parsePublicKeys(publicKeys) }),
    /** The gateway's check of users' own tokens. */
    edge: createEdgeAuthenticator({
      issuer,
      userKeys: createLocalJWKSet(jwks),
      serviceKeys: parsePublicKeys(publicKeys),
    }),
    /** The token of a donor who followed an emailed link. Only the gateway takes it. */
    donorToken: (id: string) =>
      createDonorTokens({ privateKey: parsePrivateKey(serviceKeys.get(DONOR_SIGN_IN) ?? "") }).for(
        id,
      ),
    privateKeyOf: (service: ServiceName) => serviceKeys.get(service) ?? "",
    /** A user as the gateway passes them on to `to`. */
    userContext: (
      { id = "test-user", roles, countries = [], programmes = [] }: Omit<TestUser, "claims">,
      to: ServiceName,
    ) =>
      createUserContexts({ privateKey: parsePrivateKey(serviceKeys.get(EDGE) ?? "") }).for(
        { type: "user", id, roles, countries, programmes },
        to,
      ),
    /** A user's access token, like the ones the Keycloak realm gives. Only the gateway takes it. */
    userToken: ({ id = "test-user", roles, countries = [], programmes = [], claims }: TestUser) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: issuer,
        aud: USER_AUDIENCE,
        sub: id,
        iat: now,
        exp: now + 300,
        roles: [...roles],
        countries: [...countries],
        programmes: [...programmes],
        amr: roles.some(isStaffRole) ? ["pwd", "otp"] : ["pwd"],
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", typ: USER_TOKEN_TYPE, kid: "test" })
        .sign(privateKey);
    },
    /** The token `from` sends when it calls `to`. */
    serviceToken: (from: ServiceName, to: ServiceName) =>
      createServiceTokens({
        service: from,
        privateKey: parsePrivateKey(serviceKeys.get(from) ?? ""),
      }).for(to),
    /** Serves the user keys, for tests that run a service as its own process. */
    async serveKeys(): Promise<{ env: Record<string, string>; close(): void }> {
      const server = createServer((_request, response) => {
        response.setHeader("content-type", "application/json").end(JSON.stringify(jwks));
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      return {
        env: {
          AUTH_ISSUER: issuer,
          AUTH_JWKS_URL: `http://127.0.0.1:${String(port)}/`,
          SERVICE_PUBLIC_KEYS: publicKeys,
        },
        close: () => server.close(),
      };
    },
  };
}

/**
 * Calls an endpoint as every role and every service in turn, with real
 * tokens, and says who got past the check. `send` returns the status.
 */
export async function whoMayCall(
  auth: TestAuth,
  service: ServiceName,
  send: (headers: Record<string, string>) => Promise<number>,
): Promise<{ users: Role[]; services: ServiceName[]; anonymous: boolean }> {
  const passes = async (token?: string) => {
    const status = await send(token === undefined ? {} : { authorization: `Bearer ${token}` });
    return status !== 401 && status !== 403;
  };
  const users: Role[] = [];
  for (const role of ROLES) {
    const user = { roles: [role], countries: ["*"], programmes: ["*"] };
    const token = await auth.userContext(user, service);
    if (await passes(token)) users.push(role);
  }
  const services: ServiceName[] = [];
  for (const name of SERVICE_NAMES) {
    if (await passes(await auth.serviceToken(name, service))) services.push(name);
  }
  return { users, services, anonymous: await passes() };
}

export type TestAuth = Awaited<ReturnType<typeof createTestAuth>>;
