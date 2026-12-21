// Field's own sync code, on phones driven from Node, against the real gateway,
// registry, vault-svc and Vault (§9.3, PLAN 3.7).
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { picture } from "../../../services/vault-svc/test/pictures.ts";
import type { EnrollmentRecord, HouseholdRecord, KeptFile } from "../src/records.ts";
import { queue, syncNow, type Api, type Outgoing, type Store, type Track } from "../src/sync.ts";
import { STATEMENT } from "../src/text.ts";
import { startStack, USERS, type Stack, type UserName } from "./stack.ts";

let stack: Stack;
beforeAll(async () => {
  stack = await startStack({
    pgUrl: inject("pgUrl"),
    redisUrl: inject("redisUrl"),
    brokers: inject("kafkaBrokers"),
    app: false,
  });
});
afterAll(() => stack.close());

/** What the Safe is, without the encryption: each value copied, as it would be read back. */
function memoryStore() {
  const values = new Map<string, unknown>();
  const store: Store = {
    get: (key) => Promise.resolve(values.get(key)),
    put: async (key, value, instead = []) => {
      for (const gone of instead) values.delete(gone);
      values.set(key, structuredClone(value));
      await Promise.resolve();
    },
    putAll: async (entries, instead = []) => {
      for (const gone of instead) values.delete(gone);
      for (const [key, value] of entries) values.set(key, structuredClone(value));
      await Promise.resolve();
    },
    all: (prefix) =>
      Promise.resolve(
        [...values.keys()]
          .filter((key) => key.startsWith(prefix))
          .sort()
          .map((key) => values.get(key)),
      ),
    putBytes: async (key, bytes) => {
      values.set(key, bytes.slice(0));
      await Promise.resolve();
    },
    getBytes: (key) => Promise.resolve(values.get(key) as ArrayBuffer | undefined),
    remove: async (keys) => {
      for (const key of keys) values.delete(key);
      await Promise.resolve();
    },
  };
  return { store, values };
}

/** The gateway as one of the users; `cut` makes it go away after so many calls. */
function apiAs(user: UserName) {
  let left = Infinity;
  const api: Api = async (method, path, body) => {
    if (left <= 0) throw new TypeError("fetch failed");
    left--;
    const headers: Record<string, string> = {
      authorization: `Bearer ${await stack.signIn.auth.userToken(USERS[user])}`,
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["idempotency-key"] = uuidV7();
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${stack.gateway}/api${path}`, init);
    const answer = (await response.json().catch(() => null)) as unknown;
    // The request arrived, and was carried out; only the answer was lost.
    if (left <= 0) throw new TypeError("fetch failed");
    return { status: response.status, body: answer };
  };
  return {
    api,
    cutAfter(calls: number) {
      left = calls;
    },
    mend() {
      left = Infinity;
    },
  };
}

const FIRST = ["Achieng", "Akinyi", "Atieno", "Awino", "Adhiambo", "Anyango", "Auma", "Apiyo"];
const LAST = ["Odhiambo", "Otieno", "Ouma", "Okoth", "Owino", "Onyango", "Ochieng", "Omondi"];
const nameOf = (n: number) =>
  `${FIRST[n % 8] ?? ""} ${LAST[Math.floor(n / 8) % 8] ?? ""} ${["Nyar", "Wuod", "Min"][Math.floor(n / 64) % 3] ?? ""}${String(n)}`;
const placeOf = (n: number) => `${(0.178312 + n * 0.00002).toFixed(6)},34.301277`;
const hash = (text: string) => "ab".repeat(31) + text.padStart(2, "0").slice(-2);

function household(n: number, files: { photo?: KeptFile; evidence?: KeptFile } = {}) {
  return {
    kind: "household",
    programme_id: stack.kenya,
    recorded_at: new Date(Date.now() - 3_600_000).toISOString(),
    evidence: files.evidence ?? null,
    photo: files.photo ?? null,
    gps_accuracy: 8,
    body: {
      household_id: uuidV7(),
      beneficiary_id: uuidV7(),
      full_name: nameOf(n),
      language: "sw",
      gps: placeOf(n),
      members: 1 + (n % 9),
      consent: {
        language: "sw",
        method: "signature",
        statement: STATEMENT,
        evidence_sha256: files.evidence?.sha256 ?? hash(String(n % 100)),
        given_at: new Date(Date.now() - 3_700_000).toISOString(),
      },
    },
  } satisfies HouseholdRecord;
}
const enrollment = (counted: HouseholdRecord, n: number) =>
  ({
    kind: "enrollment",
    programme_id: stack.kenya,
    recorded_at: new Date(Date.now() - 3_500_000).toISOString(),
    evidence: null,
    photo: null,
    gps_accuracy: 8,
    body: {
      enrollment_id: uuidV7(),
      beneficiary_id: counted.body.beneficiary_id,
      full_name: counted.body.full_name,
      national_id: String(21_000_000 + n),
      date_of_birth: "1986-04-12",
      gps: counted.body.gps,
      language: "sw",
    },
  }) satisfies EnrollmentRecord;

function phone(user: UserName) {
  const { store, values } = memoryStore();
  const gateway = apiAs(user);
  const officer = { id: USERS[user].id };
  return {
    store,
    values,
    ...gateway,
    sync: () => syncNow(store, gateway.api, officer, `${user}'s phone`),
    outbox: async () => (await store.all("out:")) as Outgoing[],
    tracks: async () => (await store.all("track:")) as Track[],
    device: async () => (await store.get("device")) as { id: string; revoked: boolean },
  };
}

const asStaff = async (user: UserName, method: string, path: string, body?: object) => {
  const headers: Record<string, string> = {
    authorization: `Bearer ${await stack.signIn.auth.userToken(USERS[user])}`,
  };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = uuidV7();
  }
  const response = await fetch(`${stack.gateway}/api${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};
const howMany = async () => {
  const { body } = await asStaff("manager", "GET", `/programmes/${stack.kenya}`);
  const counts = body["beneficiaries"] as Record<string, number>;
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
};
const keep = async (store: Store, bytes: Uint8Array, type: string) => {
  const id = uuidV7();
  const buffer = new Uint8Array(bytes).buffer;
  await store.putBytes(`file:${id}`, buffer);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return { id, type, bytes: bytes.byteLength, sha256 } satisfies KeptFile;
};

describe("a phone", () => {
  it(
    "sends 200 households taken down offline, cut off halfway, with nothing lost or twice",
    { timeout: 600_000 },
    async () => {
      const it = phone("counter");
      // Set up while there was a network: the phone is known, and has its programmes.
      expect((await it.sync()).problem).toBeNull();
      expect(await it.store.get("assignments")).toMatchObject({
        programmes: [expect.objectContaining({ id: stack.kenya })],
      });
      const before = await howMany();

      // A day in the village.
      const photo = await keep(it.store, picture(7, 640, 480), "image/jpeg");
      const signature = await keep(it.store, picture(8, 300, 120), "image/jpeg");
      for (let n = 0; n < 200; n++) {
        const files = n === 0 ? { photo, evidence: signature } : {};
        const counted = household(n, files);
        await queue(it.store, counted);
        await queue(it.store, enrollment(counted, n));
      }
      expect(await it.outbox()).toHaveLength(400);

      // The network goes in the middle, after the registry took a batch in.
      it.cutAfter(12);
      const cut = await it.sync();
      expect(cut.problem).toBe("network");
      const left = (await it.outbox()).length;
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(400);

      it.mend();
      // A batch the registry took in may still be applied when the phone is back:
      // then it says to try again later, and the phone does, as it would.
      const resumed = [await it.sync()];
      while (resumed.at(-1)?.problem === "try_again_later" && resumed.length < 20) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        resumed.push(await it.sync());
      }
      expect(resumed.at(-1)?.problem).toBeNull();
      expect(resumed.map(({ refused, held }) => refused + held)).toEqual(resumed.map(() => 0));
      expect(await it.outbox()).toEqual([]);
      expect(await howMany()).toBe(before + 200);
      const tracks = await it.tracks();
      expect(tracks).toHaveLength(400);
      expect(tracks.every((track) => track.revision === 1 && track.held === null)).toBe(true);
      // The files went first, and are no longer waiting.
      expect([...it.values.keys()].filter((key) => key.startsWith("upload:"))).toEqual([]);
      // Again, as if the last answer had been lost: nothing changes.
      expect(await it.sync()).toMatchObject({ problem: null, sent: 0 });
      expect(await howMany()).toBe(before + 200);
    },
  );

  it("and another phone of the same officer change one record: a review task, nothing lost", async () => {
    const [a, b] = [phone("officer"), phone("officer")];
    const counted = household(500);
    await queue(a.store, counted);
    expect((await a.sync()).sent).toBe(1);
    // The other phone gets it, as it may still be corrected.
    expect((await b.sync()).received).toBe(1);
    expect(await b.store.get(`record:${counted.body.household_id}`)).toEqual(counted);

    // Both correct it, without a network.
    await queue(a.store, { ...counted, body: { ...counted.body, members: 4 } });
    await queue(b.store, { ...counted, body: { ...counted.body, members: 6 } });
    expect(await a.sync()).toMatchObject({ sent: 1, held: 0 });
    expect(await b.sync()).toMatchObject({ sent: 0, held: 1, problem: null });
    const [track] = (await b.tracks()).filter((t) => t.recordId === counted.body.household_id);
    expect(track?.held).toMatchObject({
      reason: "conflict",
      problem: "made_from_an_older_revision",
    });

    const { body } = await asStaff("verifier", "GET", `/programmes/${stack.kenya}/held`);
    const held = body["held"] as { revision_id: string; hold_reason: string }[];
    expect(held).toContainEqual(
      expect.objectContaining({ revision_id: track?.held?.revisionId, hold_reason: "conflict" }),
    );
    // The first phone hears of it too, and keeps what it sent.
    await a.sync();
    expect(await a.store.get(`record:${counted.body.household_id}`)).toMatchObject({
      body: { members: 4 },
    });
  });

  it("that was revoked has what it still sends quarantined", async () => {
    const it = phone("other");
    expect((await it.sync()).problem).toBeNull();
    const device = await it.device();
    const counted = household(600);
    await queue(it.store, counted);
    const revoked = await asStaff("manager", "POST", `/devices/${device.id}/revoke`, {
      reason: "Reported stolen at Ugunja market",
    });
    expect(revoked.status).toBe(200);

    const result = await it.sync();
    expect(result).toMatchObject({ held: 1, problem: "device_revoked" });
    expect(await it.device()).toMatchObject({ revoked: true });
    const { body } = await asStaff("verifier", "GET", `/programmes/${stack.kenya}/held`);
    expect(body["held"]).toContainEqual(
      expect.objectContaining({ record_id: counted.body.household_id, hold_reason: "quarantined" }),
    );
  });
});
