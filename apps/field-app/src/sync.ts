// Two-way sync with the registry (§9.3). Every record that is kept, and every
// correction of it, waits in an outbox, numbered in order and signed with this
// phone's own key when it is sent. Photos and evidence go first, in parts.
// Then what changed comes down, by a cursor of this phone's own.
//
// Nothing here needs a page: the same code runs in Node, against the real
// services, in the tests.
import type { Country } from "./checks.ts";
import { newId } from "./ids.ts";
import type { Assignments, FieldRecord, KeptFile } from "./records.ts";
import { recordKey } from "./records.ts";

/** What sync needs of the store: `Safe` is one. */
export interface Store {
  get(key: string): Promise<unknown>;
  put(key: string, value: object, instead?: readonly string[]): Promise<void>;
  putAll(
    entries: readonly (readonly [string, object])[],
    instead?: readonly string[],
  ): Promise<void>;
  all(prefix: string): Promise<unknown[]>;
  putBytes(key: string, bytes: ArrayBuffer): Promise<void>;
  getBytes(key: string): Promise<ArrayBuffer | undefined>;
  remove(keys: readonly string[]): Promise<void>;
}

/** The gateway, for whoever is signed in. Mutating calls get an Idempotency-Key there. */
export type Api = (
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: object,
) => Promise<{ status: number; body: unknown }>;

/** The records' form this app writes and reads. */
export const RECORD_FORM = 1;
/** Under the gateway's 1 MB, and done well within its time, on a slow network too. */
const BATCH = 10;
const PART_BYTES = 256 * 1024;

export interface DeviceState {
  id: string;
  /** ECDSA P-256, base64 of its DER form. The private half is under `device-key`. */
  publicKey: string;
  registered: boolean;
  revoked: boolean;
  /** The number the last record got. */
  seq: number;
  cursor: string | null;
  lastSync: string | null;
  lastProblem: string | null;
}

/** What the phone knows of a record, besides what it says. No personal data. */
export interface Track {
  recordId: string;
  kind: FieldRecord["kind"];
  programmeId: string;
  beneficiaryId: string;
  /** The last revision the registry applied. 0: none yet. */
  revision: number;
  /** Which revision the content on this phone is. Null: changed here since. */
  contentRevision: number | null;
  status: string | null;
  needsCorrection: boolean;
  held: { revisionId: string; reason: string; problem: string | null } | null;
  refused: string | null;
  /** Verified or decided: the content left this phone. */
  done: boolean;
}

export interface Outgoing {
  seq: number;
  revisionId: string;
  recordId: string;
  baseRevision: number;
  payload: string;
  /** The registry will not take it, and why. It stays here until it is corrected. */
  refused?: string;
}

interface Upload {
  fileId: string;
  programmeId: string;
  kind: "photo" | "consent_evidence";
  type: string;
  size: number;
  sha256: string;
}

const pad = (seq: number) => String(seq).padStart(12, "0");
const outKey = (seq: number) => `out:${pad(seq)}`;
const trackKey = (recordId: string) => `track:${recordId}`;
export const recordIdOf = (record: FieldRecord): string =>
  record.kind === "household" ? record.body.household_id : record.body.enrollment_id;

/** After these, nothing about them can be corrected, so nothing stays on the phone. */
const FINAL = new Set([
  "verified",
  "eligible",
  "approved",
  "active",
  "graduated",
  "rejected",
  "withdrawn",
]);

const toBase64 = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
};

/** The whole text a phone signs; the registry builds the same (devices.ts there). */
async function signedText(item: {
  deviceId: string;
  seq: number;
  revisionId: string;
  recordId: string;
  baseRevision: number;
  payload: string;
}): Promise<string> {
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(item.payload)),
  );
  return [
    "uplifta-field-record:v1",
    item.deviceId,
    String(item.seq),
    item.revisionId,
    item.recordId,
    String(item.baseRevision),
    Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(""),
  ].join("\n");
}

export const deviceOf = async (store: Store): Promise<DeviceState | undefined> =>
  (await store.get("device")) as DeviceState | undefined;

/** Made once, on this phone. The private half is kept under the PIN, like everything else. */
export async function prepareDevice(store: Store): Promise<DeviceState> {
  const known = await deviceOf(store);
  if (known !== undefined) return known;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const device: DeviceState = {
    id: newId(),
    publicKey: toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))),
    registered: false,
    revoked: false,
    seq: 0,
    cursor: null,
    lastSync: null,
    lastProblem: null,
  };
  await store.putBytes("device-key", await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  await store.put("device", device);
  return device;
}

/** Only for signing, and not extractable: no script reads it once it is open. */
async function signingKey(store: Store): Promise<CryptoKey> {
  const bytes = await store.getBytes("device-key");
  if (bytes === undefined) throw new Error("this phone has no key");
  return crypto.subtle.importKey("pkcs8", bytes, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

/**
 * Keeps a record, or a correction of it, and puts it in the outbox in one go.
 * A change that was never sent is replaced: the registry hears only the last.
 */
export async function queue(
  store: Store,
  record: FieldRecord,
  instead: readonly string[] = [],
): Promise<Track> {
  const device = await prepareDevice(store);
  const recordId = recordIdOf(record);
  const known = (await store.get(trackKey(recordId))) as Track | undefined;
  const unsent = ((await store.all("out:")) as Outgoing[]).filter(
    (out) => out.recordId === recordId,
  );
  const seq = device.seq + 1;
  const track: Track = {
    recordId,
    kind: record.kind,
    programmeId: record.programme_id,
    beneficiaryId: record.body.beneficiary_id,
    revision: 0,
    status: null,
    needsCorrection: false,
    held: null,
    refused: null,
    done: false,
    ...known,
    contentRevision: null,
  };
  if (track.done) throw new Error("this record can no longer be changed here");
  const out: Outgoing = {
    seq,
    revisionId: newId(),
    recordId,
    baseRevision: track.revision,
    payload: JSON.stringify(record),
  };
  const uploads = (
    [
      ["photo", record.photo],
      ["consent_evidence", record.evidence],
    ] as const
  ).flatMap(([kind, file]: readonly [Upload["kind"], KeptFile | null]) =>
    file === null
      ? []
      : [
          [
            `upload:${file.id}`,
            {
              fileId: file.id,
              programmeId: record.programme_id,
              kind,
              type: file.type.split(";")[0] ?? file.type,
              size: file.bytes,
              sha256: file.sha256,
            } satisfies Upload,
          ] as const,
        ],
  );
  await store.putAll(
    [
      [recordKey(record), record],
      [trackKey(recordId), { ...track, refused: null }],
      [outKey(seq), out],
      ...uploads,
      ["device", { ...device, seq }],
    ],
    [...instead, ...unsent.map((each) => outKey(each.seq))],
  );
  return track;
}

export interface SyncResult {
  sent: number;
  held: number;
  refused: number;
  received: number;
  /** What stopped it; it carries on from there next time. */
  problem: string | null;
}

class Stop extends Error {
  readonly problem: string;
  constructor(problem: string) {
    super(problem);
    this.problem = problem;
  }
}
const codeOf = (body: unknown) =>
  typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
    ? body.code
    : undefined;

/** Up, then down. Safe to stop at any point and to run again. */
export async function syncNow(
  store: Store,
  api: Api,
  officer: { id: string },
  label = "Uplifta Field",
): Promise<SyncResult> {
  const result: SyncResult = { sent: 0, held: 0, refused: 0, received: 0, problem: null };
  let device = await prepareDevice(store);
  try {
    if (!device.registered) {
      const { status, body } = await api("POST", "/devices", {
        device_id: device.id,
        public_key: device.publicKey,
        label,
      });
      if (status !== 200 && status !== 201) throw new Stop(codeOf(body) ?? "device_not_registered");
      device = { ...device, registered: true };
      await store.put("device", device);
    }
    await sendFiles(store, api, device);
    await sendRecords(store, api, device, result);
    device = (await deviceOf(store)) ?? device;
    if (!device.revoked) await receive(store, api, device, officer, result);
  } catch (error) {
    result.problem = error instanceof Stop ? error.problem : "network";
  }
  const now = (await deviceOf(store)) ?? device;
  await store.put("device", {
    ...now,
    lastProblem: result.problem,
    lastSync: result.problem === null ? new Date().toISOString() : now.lastSync,
  });
  return result;
}

async function sendFiles(store: Store, api: Api, device: DeviceState): Promise<void> {
  for (const upload of (await store.all("upload:")) as Upload[]) {
    const bytes = await store.getBytes(`file:${upload.fileId}`);
    // Removed with a photo taken again: nothing names it any more.
    if (bytes === undefined) {
      await store.remove([`upload:${upload.fileId}`]);
      continue;
    }
    const announce = () =>
      api("POST", "/sync/files", {
        device_id: device.id,
        file_id: upload.fileId,
        programme_id: upload.programmeId,
        kind: upload.kind,
        content_type: upload.type,
        size: upload.size,
        sha256: upload.sha256,
      });
    let answer = await announce();
    for (let round = 0; round < 2; round++) {
      if (answer.status !== 200) throw new Stop(codeOf(answer.body) ?? "file_not_sent");
      const { missing } = answer.body as { missing: number[] };
      for (const n of missing) {
        const part = new Uint8Array(
          bytes,
          n * PART_BYTES,
          Math.min(PART_BYTES, bytes.byteLength - n * PART_BYTES),
        );
        answer = await api("PUT", `/sync/files/${upload.fileId}/parts/${String(n)}`, {
          device_id: device.id,
          data: toBase64(part),
        });
        // All of it again: which part was wrong cannot be told.
        if (codeOf(answer.body) === "file_does_not_match") break;
        if (answer.status !== 200) throw new Stop(codeOf(answer.body) ?? "file_not_sent");
      }
      if (answer.status === 200 && (answer.body as { complete: boolean }).complete) break;
      answer = await announce();
    }
    if ((answer.body as { complete?: boolean }).complete !== true) throw new Stop("file_not_sent");
    await store.remove([`upload:${upload.fileId}`]);
  }
}

interface OutcomeView {
  revision_id: string;
  outcome: "applied" | "held" | "discarded" | "refused" | "retry";
  revision?: number;
  hold_reason?: string;
  problem?: string | null;
}

async function sendRecords(store: Store, api: Api, device: DeviceState, result: SyncResult) {
  const key = await signingKey(store);
  const waiting = ((await store.all("out:")) as Outgoing[]).filter(
    (out) => out.refused === undefined,
  );
  for (let at = 0; at < waiting.length; at += BATCH) {
    const batch = waiting.slice(at, at + BATCH);
    const items = await Promise.all(
      batch.map(async (out) => {
        const signature = await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(await signedText({ deviceId: device.id, ...out })),
        );
        return {
          revision_id: out.revisionId,
          record_id: out.recordId,
          seq: out.seq,
          base_revision: out.baseRevision,
          payload: out.payload,
          signature: toBase64(new Uint8Array(signature)),
        };
      }),
    );
    const { status, body } = await api("POST", "/sync/records", {
      device_id: device.id,
      device_time: new Date().toISOString(),
      items,
    });
    if (status !== 200) throw new Stop(codeOf(body) ?? "records_not_sent");
    const outcomes = (body as { outcomes: OutcomeView[] }).outcomes;
    for (const outcome of outcomes) {
      const out = batch.find((each) => each.revisionId === outcome.revision_id);
      if (out === undefined) continue;
      if (outcome.outcome === "retry") throw new Stop("try_again_later");
      await settle(store, out, outcome, result);
    }
  }
}

async function settle(store: Store, out: Outgoing, outcome: OutcomeView, result: SyncResult) {
  const track = (await store.get(trackKey(out.recordId))) as Track | undefined;
  if (track === undefined) return;
  switch (outcome.outcome) {
    case "applied": {
      result.sent++;
      const revision = outcome.revision ?? track.revision;
      await store.put(
        trackKey(out.recordId),
        { ...track, revision, contentRevision: revision, held: null },
        [outKey(out.seq)],
      );
      return;
    }
    case "held":
      result.held++;
      await store.put(
        trackKey(out.recordId),
        {
          ...track,
          held: {
            revisionId: out.revisionId,
            reason: outcome.hold_reason ?? "refused",
            problem: outcome.problem ?? null,
          },
        },
        [outKey(out.seq)],
      );
      return;
    case "discarded":
      await store.put(trackKey(out.recordId), { ...track, held: null }, [outKey(out.seq)]);
      return;
    case "refused":
      result.refused++;
      await store.putAll([
        [outKey(out.seq), { ...out, refused: outcome.problem ?? "refused" }],
        [trackKey(out.recordId), { ...track, refused: outcome.problem ?? "refused" }],
      ]);
      return;
    case "retry":
      return;
  }
}

interface ChangesView {
  record_form: number;
  programmes:
    | {
        programme_id: string;
        name: string;
        country: Country;
        areas: { area_id: string; name: string }[];
      }[]
    | null;
  people: { beneficiary_id: string; status: string; needs_correction: boolean }[];
  records: {
    record_id: string;
    kind: FieldRecord["kind"];
    programme_id: string;
    beneficiary_id: string;
    revision: number;
    revision_id: string | null;
    changes: {
      revision_id: string;
      device_id: string;
      state: string;
      hold_reason: string | null;
      problem: string | null;
    }[];
  }[];
  cursor: string;
  more: boolean;
}

async function receive(
  store: Store,
  api: Api,
  device: DeviceState,
  officer: { id: string },
  result: SyncResult,
) {
  let cursor = device.cursor;
  for (let page = 0; page < 1000; page++) {
    const query = new URLSearchParams({ device_id: device.id });
    if (cursor !== null) query.set("cursor", cursor);
    const { status, body } = await api("GET", `/sync/changes?${query.toString()}`);
    if (status === 403 && codeOf(body) === "device_revoked") {
      await store.put("device", { ...device, revoked: true });
      throw new Stop("device_revoked");
    }
    if (status !== 200) throw new Stop(codeOf(body) ?? "changes_not_received");
    const changes = body as ChangesView;
    if (changes.record_form > RECORD_FORM) throw new Stop("update_the_app");
    if (changes.programmes !== null) {
      const assignments: Assignments = {
        officerId: officer.id,
        downloadedAt: new Date().toISOString(),
        programmes: changes.programmes.map((p) => ({
          id: p.programme_id,
          name: p.name,
          country: p.country,
          areas: p.areas.map((a) => ({ id: a.area_id, name: a.name })),
        })),
      };
      await store.put("assignments", assignments);
    }
    const tracks = (await store.all("track:")) as Track[];
    const pending = new Set(((await store.all("out:")) as Outgoing[]).map((out) => out.recordId));
    for (const state of changes.records) {
      const known = tracks.find((t) => t.recordId === state.record_id);
      const mine = state.changes.filter((c) => c.device_id === device.id);
      const stillHeld = mine.findLast((c) => c.state === "held");
      const track: Track = {
        recordId: state.record_id,
        kind: state.kind,
        programmeId: state.programme_id,
        beneficiaryId: state.beneficiary_id,
        status: null,
        needsCorrection: false,
        refused: null,
        done: false,
        contentRevision: null,
        ...known,
        revision: state.revision,
        held:
          stillHeld === undefined
            ? null
            : {
                revisionId: stillHeld.revision_id,
                reason: stillHeld.hold_reason ?? "refused",
                problem: stillHeld.problem,
              },
      };
      // A newer one than this phone has, from another phone of theirs: unless one waits here.
      const behind =
        track.contentRevision === null
          ? known === undefined
          : track.contentRevision < state.revision;
      if (behind && !pending.has(track.recordId) && state.revision_id !== null && !track.done) {
        const fetched = await api(
          "GET",
          `/sync/records/${state.revision_id}?device_id=${encodeURIComponent(device.id)}`,
        );
        if (fetched.status === 200) {
          const record = JSON.parse((fetched.body as { payload: string }).payload) as FieldRecord;
          await store.putAll([
            [recordKey(record), record],
            [trackKey(track.recordId), { ...track, contentRevision: state.revision }],
          ]);
          result.received++;
          tracks.push({ ...track, contentRevision: state.revision });
          continue;
        }
      }
      await store.put(trackKey(track.recordId), track);
      const at = tracks.findIndex((t) => t.recordId === track.recordId);
      if (at === -1) tracks.push(track);
      else tracks[at] = track;
    }
    for (const person of changes.people) {
      for (const track of tracks.filter((t) => t.beneficiaryId === person.beneficiary_id)) {
        const done = FINAL.has(person.status) && !pending.has(track.recordId);
        const record = (await store.get(`record:${track.recordId}`)) as FieldRecord | undefined;
        const files = [record?.photo, record?.evidence].flatMap((f) =>
          f === undefined || f === null ? [] : [`file:${f.id}`],
        );
        await store.put(
          trackKey(track.recordId),
          { ...track, status: person.status, needsCorrection: person.needs_correction, done },
          // Decided about: what they told us leaves this phone.
          done ? [`record:${track.recordId}`, ...files] : [],
        );
      }
    }
    cursor = changes.cursor;
    await store.put("device", { ...((await deviceOf(store)) ?? device), cursor });
    if (!changes.more) return;
  }
}
