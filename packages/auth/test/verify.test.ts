import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SignJWT, generateKeyPair, UnsecuredJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ROLES,
  SERVICE_NAMES,
  STAFF_ROLES,
  createAuthenticator,
  createEdgeAuthenticator,
  generateServiceKey,
  parsePrivateKey,
  parsePublicKeys,
  type Authenticate,
} from "../src/index.ts";
import { createTestAuth, type TestAuth } from "../src/testing.ts";

let auth: TestAuth;
let ledger: Authenticate;
/** The gateway's check of users' own tokens. */
let edge: TestAuth["edge"];
beforeAll(async () => {
  auth = await createTestAuth();
  edge = auth.edge;
  ledger = auth.authenticatorOf("ledger-svc");
});

const now = () => Math.floor(Date.now() / 1000);
const code = (expected: string) => ({ name: "AuthError", code: expected });

/** A service token with anything about it changed. */
const forged = (changes: { key?: string; header?: object; claims?: object }) =>
  new SignJWT({
    iss: "payout-svc",
    sub: "payout-svc",
    aud: "ledger-svc",
    iat: now(),
    exp: now() + 60,
    ...changes.claims,
  })
    .setProtectedHeader({
      alg: "EdDSA",
      typ: "uplifta-service+jwt",
      kid: "payout-svc",
      ...changes.header,
    })
    .sign(parsePrivateKey(changes.key ?? payoutKey));

const payoutKey = generateServiceKey();
let payoutOnly: Authenticate;
beforeAll(async () => {
  const { formatPublicKeys } = await import("../src/index.ts");
  const other = generateServiceKey();
  payoutOnly = createAuthenticator({
    service: "ledger-svc",
    serviceKeys: parsePublicKeys(
      formatPublicKeys([
        ["payout-svc", payoutKey],
        ["recon-svc", other],
      ]),
    ),
  });
});

describe("user tokens", () => {
  it("become a principal with roles, countries and programmes", async () => {
    const token = await auth.userToken({
      id: "u1",
      roles: ["verifier"],
      countries: ["KE"],
      programmes: ["p1"],
      claims: { email: "someone@example.org" },
    });
    expect(await edge(token)).toEqual({
      type: "user",
      id: "u1",
      roles: ["verifier"],
      countries: ["KE"],
      programmes: ["p1"],
    });
  });

  it("without countries or programmes reach none", async () => {
    const claims = { countries: undefined, programmes: undefined };
    expect(await edge(await auth.userToken({ roles: ["auditor"], claims }))).toMatchObject({
      countries: [],
      programmes: [],
    });
  });

  it("ignore roles that are not ours", async () => {
    const claims = { roles: ["donor", "staff", "offline_access", "superuser"] };
    expect(await edge(await auth.userToken({ roles: [], claims }))).toMatchObject({
      roles: ["donor"],
    });
  });

  it("are refused once expired", async () => {
    const claims = { iat: now() - 400, exp: now() - 100 };
    await expect(edge(await auth.userToken({ roles: ["donor"], claims }))).rejects.toMatchObject(
      code("token_expired"),
    );
  });

  it.each([
    ["another issuer", { iss: "https://evil.test/realms/uplifta" }],
    ["another audience, like an ID token", { aud: "admin-web" }],
    ["no subject", { sub: undefined }],
    ["no expiry", { exp: undefined }],
    ["not valid yet", { nbf: 99_999_999_999 }],
    ["malformed roles", { roles: "auditor" }],
  ])("are refused with %s", async (_name, claims) => {
    await expect(edge(await auth.userToken({ roles: ["donor"], claims }))).rejects.toMatchObject(
      code("invalid_token"),
    );
  });

  it.each(STAFF_ROLES)("of a %s are refused without a second factor", async (role) => {
    for (const amr of [["pwd"], [], undefined]) {
      await expect(
        edge(await auth.userToken({ roles: ["donor", role], claims: { amr } })),
      ).rejects.toMatchObject(code("mfa_required"));
    }
  });

  it("are refused when someone else signed them, or nobody did", async () => {
    const claims = { iss: auth.issuer, aud: "uplifta-api", sub: "u", iat: now(), exp: now() + 60 };
    const { privateKey } = await generateKeyPair("RS256");
    const header = { alg: "RS256", typ: "at+jwt", kid: "test" };
    const stolen = await new SignJWT(claims).setProtectedHeader(header).sign(privateKey);
    await expect(edge(stolen)).rejects.toMatchObject(code("invalid_token"));
    await expect(edge(new UnsecuredJWT(claims).encode())).rejects.toMatchObject(
      code("invalid_token"),
    );
    const [, body = "", signature = ""] = (await auth.userToken({ roles: ["donor"] })).split(".");
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "at+jwt" })).toString("base64url");
    for (const token of [`${none}.${body}.`, `${none}.${body}.${signature}`]) {
      await expect(edge(token)).rejects.toMatchObject(code("invalid_token"));
    }
  });

  it("cannot be checked while the provider is down: refused, and told apart", async () => {
    const check = createEdgeAuthenticator({
      issuer: auth.issuer,
      userKeys: new URL("http://127.0.0.1:1/certs"),
      serviceKeys: parsePublicKeys(auth.publicKeys),
    });
    await expect(check(await auth.userToken({ roles: ["donor"] }))).rejects.toMatchObject(
      code("auth_unavailable"),
    );
  });

  it("work only at the gateway, which takes nothing else", async () => {
    await expect(ledger(await auth.userToken({ roles: ["auditor"] }))).rejects.toMatchObject(
      code("invalid_token"),
    );
    for (const token of [
      await auth.serviceToken("payout-svc", "api-gateway"),
      await auth.userContext({ roles: ["auditor"] }, "api-gateway"),
    ]) {
      await expect(edge(token)).rejects.toMatchObject(code("invalid_token"));
    }
  });
});

describe("user contexts", () => {
  const user = { id: "u1", roles: ["verifier"], countries: ["KE"], programmes: ["p1"] } as const;

  it("carry the user to one service", async () => {
    expect(await ledger(await auth.userContext(user, "ledger-svc"))).toEqual({
      type: "user",
      ...user,
    });
    await expect(ledger(await auth.userContext(user, "vault-svc"))).rejects.toMatchObject(
      code("invalid_token"),
    );
  });

  it("can be signed only by the gateway: no other service can speak for a user", async () => {
    const claims = { sub: "u1", roles: ["finance_approver"], countries: ["*"] };
    const typ = "uplifta-user-context+jwt";
    for (const changes of [
      { claims, header: { typ } },
      { claims: { ...claims, iss: "api-gateway" }, header: { typ } },
      { claims: { ...claims, iss: "api-gateway" }, header: { typ, kid: "api-gateway" } },
    ]) {
      const token = await forged({ ...changes, key: auth.privateKeyOf("payout-svc") });
      await expect(ledger(token)).rejects.toMatchObject(code("invalid_token"));
    }
    // The same token is accepted from the gateway, so it was the key that failed.
    const genuine = { claims: { ...claims, iss: "api-gateway" }, header: { typ } };
    const token = await forged({ ...genuine, key: auth.privateKeyOf("api-gateway") });
    expect(await ledger(token)).toMatchObject({ id: "u1", roles: ["finance_approver"] });
  });

  it("last a minute, whatever they say", async () => {
    const claims = { iss: "api-gateway", sub: "u1", iat: now() - 70, exp: now() + 86_400 };
    const header = { typ: "uplifta-user-context+jwt" };
    const token = await forged({ claims, header, key: auth.privateKeyOf("api-gateway") });
    await expect(ledger(token)).rejects.toMatchObject(code("token_expired"));
  });
});

describe("service tokens", () => {
  it("say which service is calling", async () => {
    expect(await ledger(await auth.serviceToken("payout-svc", "ledger-svc"))).toEqual({
      type: "service",
      id: "payout-svc",
    });
    expect(await payoutOnly(await forged({}))).toMatchObject({ id: "payout-svc" });
  });

  it("work only at the service they were made for", async () => {
    await expect(ledger(await auth.serviceToken("payout-svc", "vault-svc"))).rejects.toMatchObject(
      code("invalid_token"),
    );
  });

  it("cannot name another service: the key decides who is speaking", async () => {
    for (const changes of [
      { header: { kid: "recon-svc" }, claims: { iss: "recon-svc", sub: "recon-svc" } },
      { claims: { iss: "recon-svc", sub: "recon-svc" } },
      { claims: { sub: "recon-svc" } },
      { header: { kid: "audit-svc" } }, // no key known
      { header: { kid: "refund-svc" } }, // no such service
      { header: { kid: undefined } },
      { key: generateServiceKey() },
    ]) {
      await expect(
        payoutOnly(await forged(changes)),
        JSON.stringify(changes),
      ).rejects.toMatchObject(code("invalid_token"));
    }
  });

  it("are refused once expired, and cannot give themselves a longer life", async () => {
    const old = { iat: now() - 70, exp: now() - 10 };
    await expect(payoutOnly(await forged({ claims: old }))).rejects.toMatchObject(
      code("token_expired"),
    );
    const long = { iat: now() - 70, exp: now() + 86_400 };
    await expect(payoutOnly(await forged({ claims: long }))).rejects.toMatchObject(
      code("token_expired"),
    );
    const future = { iat: now() + 3600, exp: now() + 7200 };
    await expect(payoutOnly(await forged({ claims: future }))).rejects.toMatchObject(
      code("invalid_token"),
    );
  });

  it("cannot be used as a user, whatever they claim", async () => {
    const claims = {
      iss: auth.issuer,
      aud: "uplifta-api",
      sub: "someone",
      roles: ["finance_approver"],
      amr: ["pwd", "otp"],
    };
    // Dressed as a user's token, but signed with a service's key.
    for (const kid of ["test", "payout-svc"]) {
      const token = await forged({ claims, header: { typ: "at+jwt", kid } });
      await expect(ledger(token)).rejects.toMatchObject(code("invalid_token"));
      await expect(edge(token)).rejects.toMatchObject(code("invalid_token"));
    }
    // A true service token with roles in it is still only the service.
    const roles = { roles: ["finance_approver"], amr: ["pwd", "otp"], countries: ["*"] };
    expect(await payoutOnly(await forged({ claims: roles }))).toEqual({
      type: "service",
      id: "payout-svc",
    });
  });

  it("a user's token cannot be used as a service", async () => {
    const [, body = "", signature = ""] = (
      await auth.userToken({
        roles: ["admin"],
        claims: { iss: "payout-svc", sub: "payout-svc", aud: "ledger-svc" },
      })
    ).split(".");
    const header = { alg: "RS256", typ: "uplifta-service+jwt", kid: "payout-svc" };
    const encoded = Buffer.from(JSON.stringify(header)).toString("base64url");
    await expect(ledger(`${encoded}.${body}.${signature}`)).rejects.toMatchObject(
      code("invalid_token"),
    );
  });
});

describe("what is not a token", () => {
  it.each(["", "x", "a.b.c", "....", "eyJhbGciOiJSUzI1NiJ9.e30.AA"])(
    "%j is refused",
    async (text) => {
      await expect(edge(text)).rejects.toMatchObject(code("invalid_token"));
      await expect(ledger(text)).rejects.toMatchObject(code("invalid_token"));
    },
  );
});

describe("tokens of donors who signed in by email", () => {
  const donorToken = async (
    signer: "signin-svc" | "donation-svc",
    change: Record<string, unknown> = {},
  ) =>
    new SignJWT({
      iss: "signin-svc",
      aud: "uplifta-api",
      sub: "donor-1",
      iat: now(),
      exp: now() + 300,
      ...change,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "uplifta-donor+jwt", kid: "signin-svc" })
      .sign(parsePrivateKey(auth.privateKeyOf(signer)));

  it("are taken by the gateway, and by no service", async () => {
    const token = await auth.donorToken("donor-1");
    expect(await auth.edge(token)).toEqual({
      type: "user",
      id: "donor-1",
      roles: ["donor"],
      countries: [],
      programmes: [],
    });
    await expect(auth.authenticatorOf("donation-svc")(token)).rejects.toMatchObject(
      code("invalid_token"),
    );
  });

  it("make a donor and nothing more, whatever they say", async () => {
    const token = await donorToken("signin-svc", {
      roles: ["admin", "finance_approver"],
      countries: ["*"],
      programmes: ["*"],
      amr: ["pwd", "otp"],
    });
    expect(await auth.edge(token)).toMatchObject({
      roles: ["donor"],
      countries: [],
      programmes: [],
    });
  });

  it.each([
    ["another issuer", { iss: "donation-svc" }],
    ["another audience", { aud: "donation-svc" }],
    ["no subject", { sub: undefined }],
    ["no expiry", { exp: undefined }],
    ["a longer life than they may have", { iat: now() - 400, exp: now() + 3600 }],
  ])("are refused with %s", async (_name, change) => {
    await expect(auth.edge(await donorToken("signin-svc", change))).rejects.toMatchObject({
      name: "AuthError",
    });
  });

  it("are refused when another service signed them", async () => {
    await expect(auth.edge(await donorToken("donation-svc"))).rejects.toMatchObject(
      code("invalid_token"),
    );
  });
});

describe("names", () => {
  it("of services are those of the databases list, so none is forgotten", () => {
    const file = join(import.meta.dirname, "../../../infra/postgres/databases.txt");
    const listed = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => line.split(" ")[0])
      .filter((name) => name !== "keycloak");
    expect([...SERVICE_NAMES]).toEqual(listed);
  });

  it("of roles are the spec's ten (§5.4, D41)", () => {
    expect(ROLES).toHaveLength(10);
  });
});
