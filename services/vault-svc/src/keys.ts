// Vault's transit engine (§5.5). The master key and the blind index's key never
// leave Vault: it encrypts and hashes for us.

/** Vault did not answer, is sealed, or refused our token. Nothing was decided. */
export class KeysUnavailable extends Error {
  override name = "KeysUnavailable";
}

export interface Keys {
  /** Encrypts data keys with the master key's newest version. */
  wrap(keys: readonly Buffer[]): Promise<string[]>;
  unwrap(wrapped: string): Promise<Buffer>;
  unwrapAll(wrapped: readonly string[]): Promise<Buffer[]>;
  /** Encrypts wrapped keys anew, with the newest version, without showing them to us. */
  rewrap(wrapped: readonly string[]): Promise<string[]>;
  /** Keyed hashes: the same for the same text. */
  hash(texts: readonly string[]): Promise<string[]>;
  /** The master key's newest version. Also the readiness check. */
  newestVersion(): Promise<number>;
  /** Our token ends if it is not renewed. */
  renewToken(): Promise<void>;
}

interface Options {
  address: string;
  token: string;
  timeoutMs?: number;
}

interface Batch {
  data: { batch_results: Record<string, unknown>[] };
}

export function vaultKeys({ address, token, timeoutMs = 3000 }: Options): Keys {
  async function call(path: string, body?: object, method = "POST"): Promise<unknown> {
    let status: number;
    let text: string;
    try {
      const response = await fetch(`${address}/v1/${path}`, {
        method,
        headers: { "x-vault-token": token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new KeysUnavailable(`Vault did not answer ${path}`, { cause: error });
    }
    // Its answer is never put in an error: it could hold what we asked about.
    if (status === 400) throw new Error(`Vault refused what ${path} was given`);
    if (status !== 200) {
      throw new KeysUnavailable(`Vault answered ${String(status)} to ${path}`);
    }
    return JSON.parse(text);
  }

  async function batch(path: string, inputs: object[], field: string): Promise<string[]> {
    if (inputs.length === 0) return [];
    const { data } = (await call(path, { batch_input: inputs })) as Batch;
    const results = data.batch_results.map((result) => result[field]);
    const texts = results.filter((result) => typeof result === "string");
    if (texts.length !== inputs.length) throw new Error(`Vault did not do all of ${path}`);
    return texts;
  }

  return {
    wrap: (keys) =>
      batch(
        "transit/encrypt/pii",
        keys.map((key) => ({ plaintext: key.toString("base64") })),
        "ciphertext",
      ),
    async unwrap(wrapped) {
      const answer = await call("transit/decrypt/pii", { ciphertext: wrapped });
      return Buffer.from((answer as { data: { plaintext: string } }).data.plaintext, "base64");
    },
    unwrapAll: async (wrapped) =>
      (
        await batch(
          "transit/decrypt/pii",
          wrapped.map((ciphertext) => ({ ciphertext })),
          "plaintext",
        )
      ).map((key) => Buffer.from(key, "base64")),
    rewrap: (wrapped) =>
      batch(
        "transit/rewrap/pii",
        wrapped.map((ciphertext) => ({ ciphertext })),
        "ciphertext",
      ),
    hash: (texts) =>
      batch(
        "transit/hmac/pii-index",
        texts.map((text) => ({ input: Buffer.from(text).toString("base64") })),
        "hmac",
      ),
    async newestVersion() {
      const answer = await call("transit/keys/pii", undefined, "GET");
      return (answer as { data: { latest_version: number } }).data.latest_version;
    },
    async renewToken() {
      await call("auth/token/renew-self", {});
    },
  };
}
