// The realm in infra/keycloak, loaded into a real Keycloak and signed in to
// the way a browser does it. Its tokens go through our own check.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SignInStopped,
  applyRealm,
  signIn,
  type KeycloakAdmin,
  type Tokens,
} from "../../../../scripts/lib/keycloak.ts";
import {
  ROLES,
  STAFF_ROLES,
  createAuthenticator,
  parsePublicKeys,
  type Role,
} from "../../src/index.ts";
import { createTestAuth } from "../../src/testing.ts";

const infra = join(import.meta.dirname, "../../../../infra");
const realmFile = readFileSync(join(infra, "keycloak/uplifta-realm.json"), "utf8");
// The image the local stack runs.
const image =
  /image: (\S+\/keycloak:\S+)/.exec(readFileSync(join(infra, "docker-compose.yml"), "utf8"))?.[1] ??
  "";
const secrets = { password: "correct-horse-battery", otpSecret: "a1b2c3d4e5f60718293a" };

let container: StartedTestContainer | undefined;
let admin: KeycloakAdmin;
let issuer: string;
let headers: Record<string, string>;

beforeAll(async () => {
  container = await new GenericContainer(image)
    .withEnvironment({
      KC_BOOTSTRAP_ADMIN_USERNAME: "admin",
      KC_BOOTSTRAP_ADMIN_PASSWORD: "admin-password",
    })
    .withCommand(["start-dev"])
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp("/realms/master", 8080))
    .withStartupTimeout(400_000)
    .start();
  const url = `http://${container.getHost()}:${String(container.getMappedPort(8080))}`;
  admin = { url, password: "admin-password" };
  issuer = `${url}/realms/uplifta`;
  expect(await applyRealm(admin, realmFile, secrets)).toBe("created");
  headers = await adminHeaders();
});
afterAll(() => container?.stop());

async function adminHeaders(): Promise<Record<string, string>> {
  const response = await fetch(`${admin.url}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: "admin",
      password: admin.password,
    }),
  });
  const { access_token } = (await response.json()) as { access_token: string };
  return { authorization: `Bearer ${access_token}`, "content-type": "application/json" };
}

const APPS = { "connect-web": 5171, "admin-web": 5172, "field-app": 5173 } as const;
type AppName = keyof typeof APPS;
const enter = (client: AppName, username: string, otpSecret: string | null = secrets.otpSecret) =>
  signIn({
    issuer,
    client,
    redirectUri: `http://localhost:${String(APPS[client])}/auth/callback`,
    username,
    password: secrets.password,
    ...(otpSecret === null ? {} : { otpSecret }),
    // Some users sign in twice, and a code works once.
    waitForNextCode: otpSecret === secrets.otpSecret,
  });
const userOf = (role: Role) => role.replaceAll("_", "-");
const check = async (token: string) => {
  const { publicKeys } = await createTestAuth();
  return createAuthenticator({
    service: "ledger-svc",
    issuer,
    userKeys: new URL(`${issuer}/protocol/openid-connect/certs`),
    serviceKeys: parsePublicKeys(publicKeys),
  })(token);
};
const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;

describe("signing in", () => {
  it.each(ROLES)("gives the %s test user their role and nothing more", async (role) => {
    const tokens = await enter(role === "donor" ? "connect-web" : "admin-web", userOf(role));
    expect(await check(tokens.access_token)).toMatchObject({ type: "user", roles: [role] });
    // No email, no name: tokens end up in many places.
    expect(Object.keys(claims(tokens.access_token)).join()).not.toMatch(/mail|name/);
    // An ID token says who signed in to an app. It opens nothing.
    await expect(check(tokens.id_token)).rejects.toMatchObject({ code: "invalid_token" });
  });

  it.each(STAFF_ROLES)("asks a %s for a one-time code", async (role) => {
    await expect(enter("admin-web", userOf(role), null)).rejects.toMatchObject({
      page: "one_time_code",
    });
  });

  it("does not let staff in with a wrong code", async () => {
    await expect(enter("admin-web", "auditor", "another-secret")).rejects.toMatchObject({
      page: "one_time_code",
    });
  });

  it("makes staff without a second factor set one up first", async () => {
    const created = await fetch(`${admin.url}/admin/realms/uplifta/users`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        username: "new-verifier",
        enabled: true,
        credentials: [{ type: "password", value: secrets.password }],
      }),
    });
    expect(created.status).toBe(201);
    const user = created.headers.get("location") ?? "";
    const role = await fetch(`${admin.url}/admin/realms/uplifta/roles/verifier`, { headers });
    await fetch(`${user}/role-mappings/realm`, {
      method: "POST",
      headers,
      body: JSON.stringify([await role.json()]),
    });
    await expect(enter("admin-web", "new-verifier", null)).rejects.toBeInstanceOf(SignInStopped);
    await fetch(user, { method: "DELETE", headers });
  });
});

describe("the apps", () => {
  it("carry only the roles their users need there", async () => {
    const rolesAt = async (app: AppName, user: string) =>
      check((await enter(app, user)).access_token).then((p) => (p.type === "user" ? p.roles : []));
    expect(await rolesAt("connect-web", "finance-approver")).toEqual([]);
    expect(await rolesAt("field-app", "programme-manager")).toEqual([]);
    expect(await rolesAt("field-app", "field-officer")).toEqual(["field_officer"]);
  });

  it("never send us a password: the password grant is off", async () => {
    for (const client of [...Object.keys(APPS), "admin-cli"]) {
      const response = await fetch(`${issuer}/protocol/openid-connect/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "password",
          client_id: client,
          username: "donor",
          password: secrets.password,
        }),
      });
      expect(response.ok, client).toBe(false);
    }
  });
});

describe("a session", () => {
  let tokens: Tokens;
  const refresh = (token: string) =>
    fetch(`${issuer}/protocol/openid-connect/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "admin-web",
        refresh_token: token,
      }),
    });
  beforeAll(async () => {
    tokens = await enter("admin-web", "risk-analyst");
  });

  it("gives tokens that last five minutes", () => {
    const { iat, exp } = claims(tokens.access_token);
    expect(Number(exp) - Number(iat)).toBe(300);
  });

  it("keeps its second factor when refreshed, and a refresh token works once", async () => {
    const response = await refresh(tokens.refresh_token);
    expect(response.status).toBe(200);
    const next = (await response.json()) as Tokens;
    expect(await check(next.access_token)).toMatchObject({ roles: ["risk_analyst"] });
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
  });
});

// Last, because it replaces the realm.
describe("applyRealm", () => {
  const changed = realmFile.replace('"displayName": "Uplifta"', '"displayName": "Uplifta 2"');

  it("leaves an unchanged realm alone, and replaces an outdated one", async () => {
    expect(changed).not.toBe(realmFile);
    expect(await applyRealm(admin, realmFile, secrets)).toBe("unchanged");
    expect(await applyRealm(admin, changed, secrets)).toBe("replaced");
  });

  it("keeps a realm that has users of its own", async () => {
    await fetch(`${admin.url}/admin/realms/uplifta/users`, {
      method: "POST",
      headers: await adminHeaders(),
      body: JSON.stringify({ username: "a-real-donor", enabled: true }),
    });
    expect(await applyRealm(admin, realmFile, secrets)).toBe("kept");
  });
});
