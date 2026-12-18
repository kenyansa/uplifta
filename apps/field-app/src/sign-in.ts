// Signing officers in with the identity provider: the authorization code flow
// with PKCE (ADR-0006). It needs a network, so it is only for talking to the
// gateway; what opens the app in the field is the PIN. The token is in memory
// only and lasts minutes. After that the provider is asked again.
declare const __AUTH_ISSUER__: string;
const ENDPOINT = `${__AUTH_ISSUER__}/protocol/openid-connect`;
const CLIENT = "field-app";
const CALLBACK = "/auth/callback";
/** In this tab only: what the way back from the provider is checked against. */
const UNDER_WAY = "uplifta.sign-in";
const redirectUri = () => `${location.origin}${CALLBACK}`;

export interface SignedIn {
  id: string;
  roles: readonly string[];
  token: string;
  expiresAt: number;
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** Leaves for the provider's page, and comes back to the one that is open now. */
export async function signIn(): Promise<void> {
  const verifier = random();
  const state = random();
  sessionStorage.setItem(
    UNDER_WAY,
    JSON.stringify({ verifier, state, returnTo: location.pathname }),
  );
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const query = new URLSearchParams({
    client_id: CLIENT,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "openid",
    state,
    code_challenge: base64url(new Uint8Array(challenge)),
    code_challenge_method: "S256",
  });
  location.assign(`${ENDPOINT}/auth?${query.toString()}`);
}

/** Once, when the app opens: whoever comes back from signing in. Throws if that went wrong. */
export async function comeBack(): Promise<SignedIn | undefined> {
  if (location.pathname !== CALLBACK) return undefined;
  const answer = new URLSearchParams(location.search);
  const { verifier, state, returnTo } = JSON.parse(
    sessionStorage.getItem(UNDER_WAY) ?? "{}",
  ) as Record<string, string | undefined>;
  sessionStorage.removeItem(UNDER_WAY);
  // Away from the address with the code in it, whatever happens next.
  history.replaceState(null, "", returnTo ?? "/");
  const code = answer.get("code");
  // Without our own state nobody here asked for this: it could be somebody else's session.
  if (verifier === undefined || state === undefined || answer.get("state") !== state || !code) {
    throw new Error("sign-in failed");
  }
  const response = await fetch(`${ENDPOINT}/token`, {
    method: "POST",
    body: new URLSearchParams({
      client_id: CLIENT,
      grant_type: "authorization_code",
      redirect_uri: redirectUri(),
      code,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error("sign-in failed");
  const body = (await response.json()) as { access_token: string; expires_in: number };
  const part = (body.access_token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(part), (letter) => letter.charCodeAt(0));
  const claims = JSON.parse(new TextDecoder().decode(bytes)) as { sub: string; roles?: string[] };
  return {
    id: claims.sub,
    roles: claims.roles ?? [],
    token: body.access_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
}
