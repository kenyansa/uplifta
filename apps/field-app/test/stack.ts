// Field as officers get it: the built app with its security policy and its
// service worker, in front of the real gateway and registry. Only the sign-in
// server is a stand-in. The site can be taken away, as a village does.
import { fileURLToPath } from "node:url";
import { SERVICE_NAMES, type ServiceName } from "@uplifta/auth";
import { TOPICS, uuidV7 } from "@uplifta/contracts";
import { createTopics, freePort, startServices, startVault } from "@uplifta/test-utils";
import { build, preview, type PreviewServer } from "vite";
import { startSignInServer, type SignInServer } from "../../admin-web/test/sign-in-server.ts";
import { openVault, provisionVault } from "../../../scripts/lib/vault.ts";
import { headersFor } from "../csp.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
export const OUT_DIR = fileURLToPath(new URL("../build/test", import.meta.url));

const officer = (id: string, countries: string[]) => ({
  id,
  roles: ["field_officer" as const],
  countries,
  programmes: ["*"],
});
export const USERS = {
  officer: officer("0f000000-0000-4000-8000-00000000000f", ["KE"]),
  other: officer("0f000000-0000-4000-8000-0000000000ff", ["KE"]),
  counter: officer("0f000000-0000-4000-8000-0000000000fe", ["KE"]),
  manager: {
    id: "0e000000-0000-4000-8000-00000000000e",
    roles: ["programme_manager" as const],
    countries: ["KE", "MW"],
    programmes: ["*"],
  },
  verifier: {
    id: "0d000000-0000-4000-8000-00000000000d",
    roles: ["verifier" as const],
    countries: ["KE"],
    programmes: ["*"],
  },
};
export type UserName = keyof typeof USERS;
export const PROGRAMME = "Kenya – Siaya pilot";
export const AREA = "Ugunja";

export interface Stack {
  site: string;
  /** The gateway itself, for calls from Node. */
  gateway: string;
  kenya: string;
  signIn: SignInServer;
  /** Nobody answers any longer, not even for the app's own files. */
  takeAway(): Promise<void>;
  /** Does nothing if it is there. */
  bringBack(): Promise<void>;
  /** Revokes every phone in use, as a supervisor does with one that is thrown away. */
  retirePhones(): Promise<void>;
  close(): Promise<void>;
}

export async function startStack(at: {
  pgUrl: string;
  redisUrl: string;
  brokers: string[];
  /** False: only the services, for phones that are driven from Node. */
  app?: boolean;
}): Promise<Stack> {
  const withApp = at.app ?? true;
  const port = await freePort();
  const site = `http://localhost:${String(port)}`;
  const [signIn, vault] = await Promise.all([
    startSignInServer(site, USERS, "field-app"),
    startVault(),
    createTopics(at.brokers, [...TOPICS, ...SERVICE_NAMES.map((name) => `dlq.${name}`)]),
  ]);
  const { auth } = signIn;
  const { rootToken } = await openVault(vault.url, undefined);
  const vaultToken = await provisionVault(vault.url, rootToken);
  process.env["AUTH_ISSUER"] = auth.issuer;
  // Vitest says "test", and Vite would build something else than officers get.
  process.env["NODE_ENV"] = "production";
  const [services] = await Promise.all([
    startServices<ServiceName>({
      pgUrl: at.pgUrl,
      brokers: at.brokers,
      names: ["api-gateway", "registry-svc", "vault-svc"],
      all: SERVICE_NAMES,
      keys: auth,
      env: () => ({
        "api-gateway": {
          AUTH_ISSUER: auth.issuer,
          AUTH_JWKS_URL: signIn.keysUrl,
          CORS_ORIGINS: site,
          REDIS_URL: at.redisUrl,
        },
        "vault-svc": { VAULT_ADDR: vault.url, VAULT_TOKEN_VAULT_SVC: vaultToken },
      }),
    }),
    withApp
      ? build({
          root,
          logLevel: "warn",
          mode: "production",
          build: { outDir: OUT_DIR, emptyOutDir: true },
        })
      : undefined,
  ]);
  const gateway = services.urlOf("api-gateway");

  // One programme here and one in a country the officer does not work in.
  const asManager = async (path: string, body: object) => {
    const response = await fetch(`${gateway}/api${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await auth.userToken(USERS.manager)}`,
        "content-type": "application/json",
        "idempotency-key": uuidV7(),
      },
      body: JSON.stringify(body),
    });
    if (response.status !== 201) throw new Error(`${path}: ${await response.text()}`);
  };
  const kenya = uuidV7();
  await asManager("/programmes", { programme_id: kenya, name: PROGRAMME, country: "KE" });
  await asManager("/programmes", { programme_id: uuidV7(), name: "Malawi", country: "MW" });
  await asManager(`/programmes/${kenya}/areas`, {
    area_id: uuidV7(),
    name: AREA,
    cells: ["856e6e3bfffffff"],
  });

  let server: PreviewServer | undefined;
  const bringBack = async () => {
    if (server !== undefined || !withApp) return;
    server = await preview({
      root,
      logLevel: "warn",
      build: { outDir: OUT_DIR },
      preview: {
        port,
        host: "localhost",
        open: false,
        headers: headersFor(auth.issuer),
        proxy: { "/api": { target: gateway } },
      },
    });
  };
  const takeAway = async () => {
    await server?.close();
    server = undefined;
  };
  await bringBack();
  return {
    site,
    gateway,
    kenya,
    signIn,
    takeAway,
    bringBack,
    retirePhones: async () => {
      const authorization = `Bearer ${await auth.userToken(USERS.manager)}`;
      const listed = await fetch(`${gateway}/api/devices`, { headers: { authorization } });
      const { devices } = (await listed.json()) as {
        devices: { device_id: string; status: string }[];
      };
      for (const { device_id: id } of devices.filter(({ status }) => status === "active")) {
        const revoked = await fetch(`${gateway}/api/devices/${id}/revoke`, {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/json",
            "idempotency-key": uuidV7(),
          },
          body: JSON.stringify({ reason: "The test phone was thrown away" }),
        });
        if (revoked.status !== 200) throw new Error(`not revoked: ${await revoked.text()}`);
      }
    },
    close: async () => {
      await takeAway();
      services.stop();
      signIn.close();
      await vault.stop();
    },
  };
}
