// The local Vault: setting it up once, unsealing it after every start, and the
// keys vault-svc works with. Used by `infra:up` and vault-svc's tests.
import { readFileSync } from "node:fs";

/** What Vault says once, when it is set up. Lost, its keys are lost too. */
export interface VaultSecrets {
  unsealKey: string;
  rootToken: string;
}

const POLICY = "vault-svc";
/** A token not used for this long is gone. vault-svc renews its own daily. */
const TOKEN_PERIOD = "768h";
/** Vault makes a new version of the key this often; vault-svc then re-wraps (§5.5). */
const ROTATE_EVERY = "2160h";

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  url: string,
  path: string,
  options: { method?: string; token?: string; body?: object; accepted?: readonly number[] } = {},
): Promise<Answer> {
  const method = options.method ?? "GET";
  const response = await fetch(`${url}/v1/${path}`, {
    method,
    headers: options.token === undefined ? {} : { "x-vault-token": options.token },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok && options.accepted?.includes(response.status) !== true) {
    throw new Error(`Vault: ${method} ${path} answered ${String(response.status)}`);
  }
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

/**
 * Sets an empty Vault up, and unseals it. Returns the secrets to keep: the
 * given ones, or new ones for an empty Vault.
 */
export async function openVault(
  url: string,
  known: VaultSecrets | undefined,
  keep: (secrets: VaultSecrets) => void = () => undefined,
): Promise<VaultSecrets> {
  const { initialized } = (await call(url, "sys/init")).body as { initialized: boolean };
  let secrets = known;
  if (!initialized) {
    const { body } = await call(url, "sys/init", {
      method: "POST",
      body: { secret_shares: 1, secret_threshold: 1 },
    });
    const made = body as { keys_base64: [string]; root_token: string };
    secrets = { unsealKey: made.keys_base64[0], rootToken: made.root_token };
    // At once: if a later step fails, they must not be lost.
    keep(secrets);
  }
  if (secrets === undefined) {
    throw new Error(
      "Vault has data, but .env has no VAULT_UNSEAL_KEY and VAULT_ROOT_TOKEN for it. " +
        "Put them back, or start over and lose the stack's data: npm run infra:reset",
    );
  }
  const { body } = await call(url, "sys/unseal", {
    method: "POST",
    body: { key: secrets.unsealKey },
    accepted: [400],
  });
  if (body["sealed"] !== false) {
    throw new Error("VAULT_UNSEAL_KEY in .env does not open Vault's data");
  }
  return secrets;
}

/**
 * Brings the keys and vault-svc's rights up to date. Keys that exist stay as
 * they are. Returns vault-svc's token: the given one while it is still good.
 */
export async function provisionVault(
  url: string,
  rootToken: string,
  serviceToken = "",
): Promise<string> {
  const token = rootToken;
  const mounts = (await call(url, "sys/mounts", { token })).body;
  if (!("transit/" in mounts)) {
    await call(url, "sys/mounts/transit", { method: "POST", token, body: { type: "transit" } });
  }
  await call(url, "transit/keys/pii", {
    method: "POST",
    token,
    body: { type: "aes256-gcm96", auto_rotate_period: ROTATE_EVERY },
  });
  // Never rotated: a new version would give the same phone number another hash.
  await call(url, "transit/keys/pii-index", {
    method: "POST",
    token,
    body: { type: "hmac", key_size: 32 },
  });
  const policy = readFileSync(new URL("../../infra/vault/vault-svc.hcl", import.meta.url), "utf8");
  await call(url, `sys/policies/acl/${POLICY}`, { method: "PUT", token, body: { policy } });

  if (serviceToken !== "") {
    const { status } = await call(url, "auth/token/lookup-self", {
      token: serviceToken,
      accepted: [403],
    });
    if (status === 200) return serviceToken;
  }
  const { body } = await call(url, "auth/token/create-orphan", {
    method: "POST",
    token,
    body: { policies: [POLICY], period: TOKEN_PERIOD, display_name: POLICY },
  });
  return (body as { auth: { client_token: string } }).auth.client_token;
}

/** Makes a new version of the key. vault-svc re-wraps its data keys at its next start or night. */
export async function rotateKey(url: string, rootToken: string): Promise<number> {
  await call(url, "transit/keys/pii/rotate", { method: "POST", token: rootToken });
  const { body } = await call(url, "transit/keys/pii", { token: rootToken });
  return (body as { data: { latest_version: number } }).data.latest_version;
}

/** Whether vault-svc's token works, and can do no more than it should. */
export async function checkVault(
  url: string,
  serviceToken: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const token = serviceToken;
    const key = await call(url, "transit/keys/pii", { token, accepted: [403, 404, 503] });
    if (key.status !== 200) {
      return { ok: false, detail: `cannot use the key (${String(key.status)}): npm run infra:up` };
    }
    const rotate = await call(url, "transit/keys/pii/rotate", {
      method: "POST",
      token,
      accepted: [403],
    });
    return rotate.status === 403
      ? { ok: true, detail: "unsealed; vault-svc may use the key, not change it" }
      : { ok: false, detail: "vault-svc may rotate the key" };
  } catch (error) {
    return { ok: false, detail: String(error) };
  }
}
