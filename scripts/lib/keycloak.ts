// The local Keycloak realm: loading it, and signing in to it the way a
// browser does. Used by `infra:up`, `npm run token` and the realm's tests.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** The demo users' secrets, filled into infra/keycloak/uplifta-realm.json. */
export interface DemoSecrets {
  password: string;
  otpSecret: string;
}

/** Where the apps are, if not on this machine. Keycloak sends people nowhere else. */
export interface AppAddresses {
  connect: string;
  admin: string;
  field: string;
}

/** As the realm's file has them. */
const LOCAL_APPS: AppAddresses = {
  connect: "http://localhost:5171",
  admin: "http://localhost:5172",
  field: "http://localhost:5173",
};

/** The realm's file with its secrets filled in. It must then have no placeholder left. */
export function renderRealm(
  file: string,
  secrets: DemoSecrets,
  apps: AppAddresses = LOCAL_APPS,
): { realm: string; users: { id: string }[] } {
  const at = (app: keyof AppAddresses) => (apps[app] === "" ? LOCAL_APPS[app] : apps[app]);
  const filled = file
    .replaceAll(LOCAL_APPS.connect, at("connect"))
    .replaceAll(LOCAL_APPS.admin, at("admin"))
    .replaceAll(LOCAL_APPS.field, at("field"))
    .replaceAll("${DEMO_USER_PASSWORD}", secrets.password)
    .replaceAll("${DEMO_USER_OTP_SECRET}", secrets.otpSecret);
  if (filled.includes("${")) throw new Error("the Keycloak realm has an unknown placeholder");
  return JSON.parse(filled) as { realm: string; users: { id: string }[] };
}

export interface KeycloakAdmin {
  url: string;
  password: string;
}

async function call(
  url: string,
  init: RequestInit,
  accepted: readonly number[] = [],
): Promise<Response> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  if (!response.ok && !accepted.includes(response.status)) {
    const { pathname } = new URL(url);
    throw new Error(
      `Keycloak: ${init.method ?? "GET"} ${pathname} answered ${String(response.status)}: ${await response.text()}`,
    );
  }
  return response;
}

async function adminToken({ url, password }: KeycloakAdmin): Promise<string> {
  const response = await call(`${url}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: "admin",
      password,
    }),
  });
  return ((await response.json()) as { access_token: string }).access_token;
}

const REVISION = "uplifta.revision";

export type RealmOutcome = "created" | "replaced" | "unchanged" | "kept";

/**
 * Makes the realm match its file. Keycloak cannot update sign-in flows from a
 * file, so a realm made from an older one is deleted and created again. One
 * that has users of its own is kept instead: they would be lost.
 */
export async function applyRealm(
  admin: KeycloakAdmin,
  file: string,
  secrets: DemoSecrets,
  apps?: AppAddresses,
): Promise<RealmOutcome> {
  const rendered = renderRealm(file, secrets, apps);
  // Of the rendered text, so that new secrets in .env reach the realm too.
  const revision = createHash("sha256").update(JSON.stringify(rendered)).digest("hex");
  const realm = { ...rendered, attributes: { [REVISION]: revision } };

  const headers = {
    authorization: `Bearer ${await adminToken(admin)}`,
    "content-type": "application/json",
  };
  const url = `${admin.url}/admin/realms/${realm.realm}`;
  const found = await call(url, { headers }, [404]);
  if (found.ok) {
    const { attributes } = (await found.json()) as { attributes?: Record<string, string> };
    if (attributes?.[REVISION] === revision) return "unchanged";
    const existing = (await (
      await call(`${url}/users?max=1000&briefRepresentation=true`, { headers })
    ).json()) as { id: string }[];
    const ours = new Set(realm.users.map((user) => user.id));
    if (existing.some((user) => !ours.has(user.id))) return "kept";
    await call(url, { method: "DELETE", headers });
  }
  await call(`${admin.url}/admin/realms`, {
    method: "POST",
    headers,
    body: JSON.stringify(realm),
  });
  return found.ok ? "replaced" : "created";
}

/** RFC 6238, as an authenticator app computes it. Keycloak uses the secret's bytes as they are. */
export function oneTimeCode(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const value = digest.readUInt32BE((digest.at(-1) ?? 0) & 0xf) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

export interface SignIn {
  /** The realm's URL, as in the tokens' `iss`. */
  issuer: string;
  client: string;
  redirectUri: string;
  username: string;
  password: string;
  /** Left out: stop if a one-time code is asked for. */
  otpSecret?: string;
  /**
   * A code works once, so a second sign-in within 30 seconds is refused. With
   * this, wait for the next code and try once more.
   */
  waitForNextCode?: boolean;
}

export interface Tokens {
  access_token: string;
  id_token: string;
  refresh_token: string;
}

/** Sign-in stopped at a page that wants something we did not give. */
export class SignInStopped extends Error {
  readonly page: "password" | "one_time_code" | "other";

  constructor(page: SignInStopped["page"]) {
    super(`sign-in stopped at the ${page.replaceAll("_", " ")} page`);
    this.name = "SignInStopped";
    this.page = page;
  }
}

/** The authorization code flow with PKCE, filling in Keycloak's forms. */
export async function signIn(options: SignIn): Promise<Tokens> {
  const { issuer, client, redirectUri, username, password, otpSecret } = options;
  const endpoint = `${issuer}/protocol/openid-connect`;
  const verifier = randomBytes(32).toString("base64url");
  const cookies = new Map<string, string>();

  const visit = async (url: string, form?: Record<string, string>): Promise<Response> => {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; ") },
      ...(form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) }),
      signal: AbortSignal.timeout(60_000),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      cookies.set(name, value);
    }
    return response;
  };
  const submit = async (page: Response, form: Record<string, string>) => {
    const action = /<form[^>]*\saction="([^"]+)"/.exec(await page.text())?.[1];
    if (action === undefined) throw new SignInStopped("other");
    return visit(action.replaceAll("&amp;", "&"), form);
  };
  const pageOf = async (response: Response): Promise<SignInStopped["page"]> => {
    const html = await response.clone().text();
    if (html.includes('name="password"')) return "password";
    return html.includes('name="otp"') ? "one_time_code" : "other";
  };

  const query = new URLSearchParams({
    client_id: client,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    state: randomBytes(16).toString("hex"),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  let response = await visit(`${endpoint}/auth?${query.toString()}`);
  response = await submit(response, { username, password });
  if (response.status === 200) {
    const page = await pageOf(response);
    if (page !== "one_time_code" || otpSecret === undefined) throw new SignInStopped(page);
    response = await submit(response, { otp: oneTimeCode(otpSecret) });
    if (response.status === 200 && options.waitForNextCode === true) {
      await sleep(30_000 - (Date.now() % 30_000) + 500);
      response = await submit(response, { otp: oneTimeCode(otpSecret) });
    }
    if (response.status === 200) throw new SignInStopped(await pageOf(response));
  }
  const location = response.headers.get("location") ?? "";
  const code = location.startsWith(redirectUri)
    ? new URL(location).searchParams.get("code")
    : undefined;
  // For instance a page where they must set up a second factor first.
  if (code === undefined || code === null) throw new SignInStopped("other");
  const tokens = await call(`${endpoint}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }),
  });
  return (await tokens.json()) as Tokens;
}
