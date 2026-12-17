// Signing staff in with the identity provider: the authorization code flow
// with PKCE (ADR-0006). The tokens are here, in memory, and nowhere else:
// not in storage, where any script could find them later. After a reload the
// provider is asked again, which takes a moment and no password.
import { ApiError } from "./errors.ts";

declare const __AUTH_ISSUER__: string;
const ENDPOINT = `${__AUTH_ISSUER__}/protocol/openid-connect`;
const CLIENT = "admin-web";
const CALLBACK = "/auth/callback";
const redirectUri = () => `${location.origin}${CALLBACK}`;

/** In this tab only: what the way back from the provider is checked against. */
const UNDER_WAY = "uplifta.sign-in";
/** Somebody is signed in in this tab. Not who, and nothing that opens anything. */
const SIGNED_IN = "uplifta.signed-in";

/** Renew a token that has less than this left, so that it does not end on its way. */
const MARGIN_MS = 20_000;

export interface Staff {
  id: string;
  roles: readonly string[];
  countries: readonly string[];
  programmes: readonly string[];
}

interface Tokens {
  access: string;
  refresh: string;
  id: string;
  expiresAt: number;
}
let tokens: Tokens | undefined;
let renewing: Promise<string> | undefined;
let onEnd: () => void = () => undefined;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Who the token says this is. Only to show the right pages: what somebody may
 * do is decided by the services, from the same token.
 */
function staffOf(access: string): Staff {
  const part = (access.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(part), (letter) => letter.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Staff> & { sub: string };
  return {
    id: claims.sub,
    roles: claims.roles ?? [],
    countries: claims.countries ?? [],
    programmes: claims.programmes ?? [],
  };
}

async function askForTokens(form: Record<string, string>): Promise<Tokens> {
  let response: Response;
  try {
    response = await fetch(`${ENDPOINT}/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: CLIENT, ...form }),
    });
  } catch {
    throw new ApiError(0, "offline");
  }
  if (!response.ok) {
    // 400: the code or the session is over. Anything else may pass.
    throw new ApiError(response.status === 400 ? 401 : response.status, "sign_in_failed");
  }
  const body = (await response.json()) as {
    access_token: string;
    refresh_token: string;
    id_token: string;
    expires_in: number;
  };
  return {
    access: body.access_token,
    refresh: body.refresh_token,
    id: body.id_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
}

/** Leaves for the provider's sign-in page. `silent`: comes straight back if it would have to ask. */
async function leave(returnTo: string, silent: boolean): Promise<void> {
  const verifier = random();
  const state = random();
  sessionStorage.setItem(UNDER_WAY, JSON.stringify({ verifier, state, returnTo }));
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    client_id: CLIENT,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "openid",
    state,
    code_challenge: base64url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
    ...(silent ? { prompt: "none" } : {}),
  });
  location.assign(`${ENDPOINT}/auth?${query.toString()}`);
}

/** Sign in, and come back to the page that is open now. */
export const signIn = () => leave(`${location.pathname}${location.search}`, false);

async function comeBack(): Promise<Staff | undefined> {
  const answer = new URLSearchParams(location.search);
  const kept = sessionStorage.getItem(UNDER_WAY);
  sessionStorage.removeItem(UNDER_WAY);
  const { verifier, state, returnTo } = JSON.parse(kept ?? "{}") as Record<
    string,
    string | undefined
  >;
  // Away from the address with the code in it, whatever happens next.
  history.replaceState(null, "", returnTo ?? "/");
  // Nobody here asked for this answer: it could sign them in as somebody else.
  if (verifier === undefined || state === undefined || answer.get("state") !== state) {
    throw new ApiError(400, "sign_in_failed");
  }
  const code = answer.get("code");
  if (code === null) {
    // The provider's session is over. Anything else is a fault.
    if (answer.get("error") === "login_required") return undefined;
    throw new ApiError(400, "sign_in_failed");
  }
  tokens = await askForTokens({
    grant_type: "authorization_code",
    redirect_uri: redirectUri(),
    code,
    code_verifier: verifier,
  });
  sessionStorage.setItem(SIGNED_IN, "yes");
  return staffOf(tokens.access);
}

/** Once, when the page opens: who is it? `ended` is called if their session ends later. */
export async function start(ended: () => void): Promise<Staff | undefined> {
  onEnd = ended;
  if (location.pathname === CALLBACK) return comeBack();
  if (sessionStorage.getItem(SIGNED_IN) === null) return undefined;
  // Once only: if the provider no longer knows them, it must not go round in circles.
  sessionStorage.removeItem(SIGNED_IN);
  await leave(`${location.pathname}${location.search}`, true);
  return new Promise(() => undefined);
}

/** A refresh token works once, so everybody who needs a new token waits for the same one. */
function renew(): Promise<string> {
  renewing ??= (async () => {
    if (tokens === undefined) throw new ApiError(401, "signed_out");
    try {
      tokens = await askForTokens({ grant_type: "refresh_token", refresh_token: tokens.refresh });
      return tokens.access;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        tokens = undefined;
        sessionStorage.removeItem(SIGNED_IN);
        onEnd();
        throw new ApiError(401, "signed_out");
      }
      throw error;
    }
  })().finally(() => {
    renewing = undefined;
  });
  return renewing;
}

/** A token that is still good. `refused`: the gateway would not take this one. */
export async function accessToken(refused?: string): Promise<string> {
  if (renewing !== undefined) return renewing;
  const known = tokens;
  if (known === undefined) throw new ApiError(401, "signed_out");
  const good = known.expiresAt - Date.now() > MARGIN_MS && known.access !== refused;
  return good ? known.access : renew();
}

/** Ends the session at the provider too, or the next person at this desk could go on with it. */
export function signOut(): void {
  const query = new URLSearchParams({
    client_id: CLIENT,
    post_logout_redirect_uri: `${location.origin}/`,
    ...(tokens === undefined ? {} : { id_token_hint: tokens.id }),
  });
  tokens = undefined;
  sessionStorage.removeItem(SIGNED_IN);
  location.assign(`${ENDPOINT}/logout?${query.toString()}`);
}
