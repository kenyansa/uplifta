// A stand-in for Keycloak, with its addresses and its rules that matter to a
// browser app: PKCE, refresh tokens that work once, and a session of its own.
// The real one takes minutes to start; its realm has tests (packages/auth).
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createTestAuth, type TestAuth, type TestUser } from "@uplifta/auth/testing";

export interface SignInServer {
  auth: TestAuth;
  /** Where the gateway gets the keys that tokens are checked with. */
  keysUrl: string;
  /** How long new access tokens last, in seconds. */
  lifetime: number;
  /** How often a refresh token was used. */
  refreshes: number;
  /** Ends every session, as an administrator could. */
  endSessions(): void;
  close(): void;
}

const CLIENT = "admin-web";

export async function startSignInServer(
  site: string,
  users: Record<string, TestUser & { id: string }>,
): Promise<SignInServer> {
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const path = "/realms/uplifta/protocol/openid-connect";
  const origin = `http://localhost:${String(address.port)}`;
  const auth = await createTestAuth(`${origin}/realms/uplifta`);

  /** Session id → user. */
  const sessions = new Map<string, string>();
  const codes = new Map<string, { session: string; challenge: string }>();
  /** Refresh token → session. */
  const refreshTokens = new Map<string, string>();
  const state: SignInServer = {
    auth,
    keysUrl: `${origin}${path}/certs`,
    lifetime: 300,
    refreshes: 0,
    endSessions: () => {
      sessions.clear();
    },
    close: () => server.close(),
  };

  async function tokensFor(session: string) {
    const user = users[sessions.get(session) ?? ""];
    if (user === undefined) return undefined;
    const refresh = randomUUID();
    refreshTokens.set(refresh, session);
    const exp = Math.floor(Date.now() / 1000) + state.lifetime;
    return {
      access_token: await auth.userToken({ ...user, claims: { exp } }),
      refresh_token: refresh,
      id_token: `id-token-of-${user.id}`,
      expires_in: state.lifetime,
    };
  }

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", origin);
    const query = url.searchParams;
    const session = /session=([\w-]+)/.exec(request.headers.cookie ?? "")?.[1] ?? "";
    const to = (location: string, headers: Record<string, string> = {}) => {
      response.writeHead(302, { location, ...headers }).end();
    };
    const json = (status: number, body: object) => {
      response
        .writeHead(status, {
          "content-type": "application/json",
          "access-control-allow-origin": site,
        })
        .end(JSON.stringify(body));
    };

    switch (url.pathname.replace(path, "")) {
      case "/certs":
        json(200, auth.jwks);
        return;
      case "/auth": {
        const redirect = query.get("redirect_uri") ?? "";
        const challenge = query.get("code_challenge") ?? "";
        if (
          query.get("client_id") !== CLIENT ||
          redirect !== `${site}/auth/callback` ||
          query.get("code_challenge_method") !== "S256" ||
          challenge === ""
        ) {
          response.writeHead(400).end("this is not how Admin signs in");
          return;
        }
        const back = (said: Record<string, string>) =>
          `${redirect}?${new URLSearchParams({ state: query.get("state") ?? "", ...said }).toString()}`;
        const enter = (known: string, headers = {}) => {
          const code = randomUUID();
          codes.set(code, { session: known, challenge });
          to(back({ code }), headers);
        };
        const chosen = query.get("user");
        if (chosen !== null) {
          const started = randomUUID();
          sessions.set(started, chosen);
          enter(started, { "set-cookie": `session=${started}; Path=/; HttpOnly; SameSite=Lax` });
        } else if (sessions.has(session)) {
          enter(session);
        } else if (query.get("prompt") === "none") {
          to(back({ error: "login_required" }));
        } else {
          const links = Object.keys(users).map(
            (name) =>
              `<li><a href="${url.search.replaceAll("&", "&amp;")}&amp;user=${name}">${name}</a></li>`,
          );
          response
            .writeHead(200, { "content-type": "text/html" })
            .end(`<title>Sign in</title><link rel="icon" href="data:,"><ul>${links.join("")}</ul>`);
        }
        return;
      }
      case "/token": {
        let text = "";
        for await (const chunk of request) text += String(chunk);
        const form = new URLSearchParams(text);
        let known: string | undefined;
        if (form.get("grant_type") === "refresh_token") {
          state.refreshes++;
          const refresh = form.get("refresh_token") ?? "";
          known = refreshTokens.get(refresh);
          refreshTokens.delete(refresh);
        } else {
          const code = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          const made = createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url");
          if (code?.challenge === made) known = code.session;
        }
        const tokens = known === undefined ? undefined : await tokensFor(known);
        if (tokens === undefined) json(400, { error: "invalid_grant" });
        else json(200, tokens);
        return;
      }
      case "/logout":
        sessions.delete(session);
        to(query.get("post_logout_redirect_uri") ?? "/");
        return;
      default:
        response.writeHead(404).end();
    }
  }
  return state;
}
