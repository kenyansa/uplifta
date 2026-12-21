// An officer's phone, driven from Node: Field's own queue and sync code, with
// the Safe as plain memory (apps/field-app/test/sync.test.ts does the same).
import { randomUUID } from "node:crypto";
import type { FieldRecord } from "../../field-app/src/records.ts";
import { queue, syncNow, type Api, type Store } from "../../field-app/src/sync.ts";

function memoryStore(): Store {
  const values = new Map<string, unknown>();
  const drop = (keys: readonly string[]) => {
    for (const key of keys) values.delete(key);
  };
  return {
    get: (key) => Promise.resolve(values.get(key)),
    put: (key, value, instead = []) => {
      drop(instead);
      values.set(key, structuredClone(value));
      return Promise.resolve();
    },
    putAll: (entries, instead = []) => {
      drop(instead);
      for (const [key, value] of entries) values.set(key, structuredClone(value));
      return Promise.resolve();
    },
    all: (prefix) =>
      Promise.resolve(
        [...values.keys()]
          .filter((key) => key.startsWith(prefix))
          .sort()
          .map((key) => values.get(key)),
      ),
    putBytes: (key, bytes) => {
      values.set(key, bytes.slice(0));
      return Promise.resolve();
    },
    getBytes: (key) => Promise.resolve(values.get(key) as ArrayBuffer | undefined),
    remove: (keys) => {
      drop(keys);
      return Promise.resolve();
    },
  };
}

/** Records are kept while there is no network, and sent when somebody syncs. */
export function phoneOf(gateway: string, officer: string, token: () => Promise<string>) {
  const store = memoryStore();
  const api: Api = async (method, path, body) => {
    const headers: Record<string, string> = { authorization: `Bearer ${await token()}` };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["idempotency-key"] = randomUUID();
    }
    const response = await fetch(`${gateway}/api${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
  };
  return {
    keep: (record: FieldRecord) => queue(store, record),
    sync: () => syncNow(store, api, { id: officer }, "Phase 3 phone"),
  };
}
