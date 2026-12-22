// Two-way sync with officers' phones (§9.3, PLAN 3.7), with the vault a stand-in.
import { createHash, generateKeyPairSync } from "node:crypto";
import { STAFF_ROLES } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signedText } from "../src/devices.ts";
import { HOME, latLngToCell, startHarness, type Harness, type Who } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

interface Outcome {
  revision_id: string;
  outcome: string;
  revision?: number;
  hold_reason?: string;
  problem?: string | null;
}
interface Changes {
  http: number;
  code?: string;
  programmes: { programme_id: string; areas: { name: string }[] }[] | null;
  people: { beneficiary_id: string; status: string; needs_correction: boolean }[];
  records: {
    record_id: string;
    revision: number;
    revision_id: string | null;
    changes: { revision_id: string; state: string; hold_reason: string | null }[];
  }[];
  cursor: string;
  more: boolean;
}
type Record = ReturnType<typeof householdRecord> | ReturnType<typeof enrollmentRecord>;

const householdRecord = (programme: string, fields: object = {}) => ({
  kind: "household" as const,
  programme_id: programme,
  recorded_at: new Date(Date.now() - 3_600_000).toISOString(),
  evidence: null as null | object,
  photo: null as null | object,
  gps_accuracy: 8,
  body: h.household(fields),
});
const enrollmentRecord = (programme: string, beneficiaryId: string, fields: object = {}) => ({
  kind: "enrollment" as const,
  programme_id: programme,
  recorded_at: new Date(Date.now() - 3_600_000).toISOString(),
  evidence: null as null | object,
  photo: null as null | object,
  gps_accuracy: 8,
  body: h.enrollment(beneficiaryId, fields),
});
const idOf = (record: Record) =>
  record.kind === "household" ? record.body.household_id : record.body.enrollment_id;

/** A phone as Uplifta Field is one: a key pair of its own, and numbers in order. */
async function phone(officer: Who = h.officer) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString(
    "base64",
  );
  const id = uuidV7();
  let seq = 0;
  const it = {
    id,
    officer,
    publicKey,
    register: (label = "Tecno Spark") =>
      h.call(officer, "POST", "/devices", { device_id: id, public_key: publicKey, label }),
    async item(
      record: Record,
      {
        base = 0,
        revisionId = uuidV7(),
        at,
      }: { base?: number; revisionId?: string; at?: number } = {},
    ) {
      const payload = JSON.stringify(record);
      const number = at ?? ++seq;
      const recordId = idOf(record);
      const text = signedText({
        deviceId: id,
        seq: number,
        revisionId,
        recordId,
        baseRevision: base,
        payload,
      });
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keys.privateKey,
        Buffer.from(text),
      );
      return {
        revision_id: revisionId,
        record_id: recordId,
        seq: number,
        base_revision: base,
        payload,
        signature: Buffer.from(signature).toString("base64"),
      };
    },
    async send(items: object[], deviceTime = new Date()) {
      const answer = await h.call(officer, "POST", "/sync/records", {
        device_id: id,
        device_time: deviceTime.toISOString(),
        items,
      });
      return answer as unknown as { http: number; code?: string; outcomes: Outcome[] };
    },
    /** Sends each record as a change of its own, and says what became of each. */
    async sendAll(records: Record[], fields: { base?: number } = {}) {
      const items: object[] = [];
      for (const record of records) items.push(await it.item(record, fields));
      return (await it.send(items)).outcomes;
    },
    /**
     * What changed since the cursor, once it says what `until` waits for. The
     * feed waits for the oldest open transaction in the whole Postgres, other
     * test files' databases included, so a change can come a moment late.
     */
    async changes(cursor?: string, until: (changes: Changes) => boolean = () => true) {
      const query = cursor === undefined ? "" : `&cursor=${cursor}`;
      for (let round = 0; ; round++) {
        const answer = (await h.call(
          officer,
          "GET",
          `/sync/changes?device_id=${id}${query}`,
        )) as unknown as Changes;
        if (until(answer) || round === 50) return answer;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
  return it;
}
type Phone = Awaited<ReturnType<typeof phone>>;
async function registered(officer: Who = h.officer): Promise<Phone> {
  const it = await phone(officer);
  expect((await it.register()).http).toBe(201);
  return it;
}

/** A programme with an area around HOME, so that nobody there is a surprise. */
async function programme(): Promise<string> {
  const id = await h.programme();
  const [lat = 0, lng = 0] = HOME.split(",").map(Number);
  const area = { area_id: uuidV7(), name: "Ugunja", cells: [latLngToCell(lat, lng, 7)] };
  expect((await h.call(h.manager, "POST", `/programmes/${id}/areas`, area)).http).toBe(201);
  return id;
}
/**
 * Until the feed can give every change so far: it holds back what an older
 * transaction, anywhere in the cluster, may still come before. In CI other
 * suites keep some open.
 */
const settled = () =>
  vi.waitFor(
    async () => {
      const { rows } = await h.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM sync_feed
          WHERE txid >= pg_snapshot_xmin(pg_current_snapshot())`,
      );
      expect(rows[0]?.n).toBe(0);
    },
    { timeout: 30_000, interval: 100 },
  );
const count = async (table: string) =>
  Number((await h.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);
const audited = async (action: string) => {
  const { rows } = await h.pool.query<{ payload: { action: string; reason?: string } }>(
    "SELECT payload->'payload' AS payload FROM outbox WHERE topic = 'audit.events' ORDER BY seq",
  );
  return rows.map((row) => row.payload).filter((entry) => entry.action === action);
};

describe("a phone", () => {
  it("is registered by its officer, once, and only with a key of its own", async () => {
    const it = await phone();
    expect((await it.register()).http).toBe(201);
    expect((await it.register()).http).toBe(200);
    const other = await phone();
    const stolen = await h.call(h.officer, "POST", "/devices", {
      device_id: it.id,
      public_key: other.publicKey,
      label: "Other",
    });
    expect(stolen).toMatchObject({ http: 409, code: "device_conflict" });
    const notOurs = generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64");
    const refused = await h.call(h.officer, "POST", "/devices", {
      device_id: uuidV7(),
      public_key: notOurs,
      label: "Odd",
    });
    expect(refused).toMatchObject({ http: 422, code: "not_a_device_key" });
    expect(await audited("device.registered")).toHaveLength(1);
  });

  it("is one of at most three in use for an officer", async () => {
    for (let n = 0; n < 3; n++) await registered();
    const fourth = await phone();
    expect(await fourth.register()).toMatchObject({ http: 409, code: "too_many_devices" });
    expect((await (await phone({ role: "field_officer", id: "another" })).register()).http).toBe(
      201,
    );
  });

  it("is revoked by its officer or by a manager, for good, and by no other officer", async () => {
    const it = await registered();
    const other = { role: "field_officer" as const, id: "another" };
    const reason = { reason: "Stolen at the market" };
    expect((await h.call(other, "POST", `/devices/${it.id}/revoke`, reason)).http).toBe(404);
    const revoked = await h.call(h.manager, "POST", `/devices/${it.id}/revoke`, reason);
    expect(revoked).toMatchObject({ http: 200, status: "revoked" });
    expect((await audited("device.revoked")).map((entry) => entry.reason)).toEqual([reason.reason]);
    // It is told so, and gets nothing.
    expect(await it.changes()).toMatchObject({ http: 403, code: "device_revoked" });
    const listed = (await h.call(other, "GET", "/devices")) as unknown as { devices: object[] };
    expect(listed.devices).toEqual([]);
  });

  it("is something only the right people may touch", async () => {
    const id = uuidV7();
    const expected: [string, string, string[]][] = [
      ["POST", "/devices", ["field_officer"]],
      ["GET", "/devices", ["field_officer", "programme_manager", "risk_analyst", "admin"]],
      [
        "POST",
        `/devices/${id}/revoke`,
        ["field_officer", "programme_manager", "risk_analyst", "admin"],
      ],
      ["POST", "/sync/records", ["field_officer"]],
      ["GET", `/sync/changes?device_id=${id}`, ["field_officer"]],
      ["POST", "/sync/files", ["field_officer"]],
      [
        "GET",
        `/programmes/${id}/held`,
        ["verifier", "programme_manager", "risk_analyst", "auditor"],
      ],
      ["POST", `/held/${id}/decisions`, ["verifier", "programme_manager", "risk_analyst"]],
    ];
    for (const [method, url, users] of expected) {
      const found = await whoMayCall(h.auth, "registry-svc", async (headers) => {
        const request = { method: method as "GET", url, headers };
        return (await h.app.inject(method === "GET" ? request : { ...request, payload: {} }))
          .statusCode;
      });
      expect(found, `${method} ${url}`).toEqual({
        users: STAFF_ROLES.filter((role) => users.includes(role)),
        services: [],
        anonymous: false,
      });
    }
  });
});

describe("records up", () => {
  it("are applied once, however often they come", async () => {
    const id = await programme();
    const it = await registered();
    const counted = householdRecord(id);
    const enrolled = enrollmentRecord(id, counted.body.beneficiary_id);
    const items = [await it.item(counted), await it.item(enrolled)];
    const first = await it.send(items);
    expect(first.outcomes.map(({ outcome, revision }) => [outcome, revision])).toEqual([
      ["applied", 1],
      ["applied", 1],
    ]);
    // The answer was lost: all of it again.
    expect((await it.send(items)).outcomes).toEqual(first.outcomes);
    expect(await count("beneficiaries")).toBe(1);
    expect(await count("record_revisions")).toBe(2);
    expect((await h.person(counted.body.beneficiary_id)).status).toBe("enrolled");
  });

  it("are refused when not signed by the phone, or changed on the way", async () => {
    const id = await programme();
    const it = await registered();
    const item = await it.item(householdRecord(id));
    const changed = { ...item, payload: item.payload.replace('"members":5', '"members":9') };
    const [outcome] = (await it.send([changed])).outcomes;
    expect(outcome).toMatchObject({ outcome: "refused", problem: "bad_signature" });
    const other = await registered();
    const theirs = { ...item, signature: (await other.item(householdRecord(id))).signature };
    expect((await it.send([theirs])).outcomes[0]?.problem).toBe("bad_signature");
    expect(await count("beneficiaries")).toBe(0);
  });

  it("are refused with a number used before, and from somebody else's phone", async () => {
    const id = await programme();
    const it = await registered();
    await it.sendAll([householdRecord(id)]);
    const again = await it.item(householdRecord(id), { at: 1 });
    expect((await it.send([again])).outcomes[0]?.problem).toBe("seq_reused");
    const stranger = { role: "field_officer" as const, id: "stranger" };
    const answer = await h.call(stranger, "POST", "/sync/records", {
      device_id: it.id,
      device_time: new Date().toISOString(),
      items: [await it.item(householdRecord(id))],
    });
    expect(answer.http).toBe(404);
  });

  it("are refused outside the officer's programmes, and the phone keeps them", async () => {
    const malawi = uuidV7();
    const made = await h.call(
      { role: "programme_manager", countries: ["MW"] },
      "POST",
      "/programmes",
      { programme_id: malawi, name: "Malawi pilot", country: "MW" },
    );
    expect(made.http).toBe(201);
    const it = await registered();
    const [outcome] = await it.sendAll([householdRecord(malawi)]);
    expect(outcome).toMatchObject({ outcome: "refused", problem: "out_of_scope" });
  });

  it("go on from where a batch was cut off, with nothing lost or twice (200 households)", async () => {
    const id = await programme();
    const it = await registered();
    const households = Array.from({ length: 200 }, () => householdRecord(id));
    const records = households.flatMap((counted) => [
      counted,
      enrollmentRecord(id, counted.body.beneficiary_id),
    ]);
    const items: Awaited<ReturnType<Phone["item"]>>[] = [];
    for (const record of records) items.push(await it.item(record));
    const batches = Array.from({ length: Math.ceil(items.length / 50) }, (_, n) =>
      items.slice(n * 50, n * 50 + 50),
    );
    // The vault goes away in the middle of the third batch.
    await it.send(batches[0] ?? []);
    await it.send(batches[1] ?? []);
    h.fileStore.goneAfter(30);
    const cut = (await it.send(batches[2] ?? [])).outcomes;
    const done = cut.filter(({ outcome }) => outcome === "applied").length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(50);
    expect(cut.slice(done).every(({ outcome }) => outcome === "retry")).toBe(true);
    h.fileStore.down = false;
    // The phone sends again whatever was not done, and the rest.
    const left = items
      .filter(
        (item) => !cut.some((o) => o.revision_id === item.revision_id && o.outcome === "applied"),
      )
      .slice(100);
    for (let at = 0; at < left.length; at += 50) {
      const outcomes = (await it.send(left.slice(at, at + 50))).outcomes;
      expect(outcomes.every(({ outcome }) => outcome === "applied")).toBe(true);
    }
    expect(await count("beneficiaries")).toBe(200);
    expect(await count("households")).toBe(200);
    expect(await count("record_revisions")).toBe(400);
    const { rows } = await h.pool.query<{ status: string; n: number }>(
      "SELECT status, count(*)::int AS n FROM beneficiaries GROUP BY status",
    );
    expect(rows).toEqual([{ status: "enrolled", n: 200 }]);
    // 400 records, one by one: 40 seconds alone here, and over 60 while the
    // other suites run beside it.
  }, 120_000);

  it("are timed by the phone's clock, set right by how far it is off", async () => {
    const id = await programme();
    const it = await registered();
    const counted = householdRecord(id);
    const enrolled = {
      ...enrollmentRecord(id, counted.body.beneficiary_id),
      recorded_at: "2026-12-20T20:30:00.000Z",
    };
    const aheadMs = 2 * 3_600_000;
    await it.send(
      [await it.item(counted), await it.item(enrolled)],
      new Date(Date.now() + aheadMs),
    );
    const { rows } = await h.pool.query<{ at: Date }>(
      "SELECT enrollment_recorded_at AS at FROM beneficiaries",
    );
    const at = rows[0]?.at.getTime() ?? 0;
    expect(Math.abs(at - (Date.parse(enrolled.recorded_at) - aheadMs))).toBeLessThan(5000);
    const { rows: told } = await h.pool.query<{ recorded: string }>(
      `SELECT payload->'payload'->>'recorded_at' AS recorded FROM outbox
        WHERE payload->>'type' = 'registry.beneficiary_enrolled'`,
    );
    expect(told.map(({ recorded }) => Date.parse(recorded))).toEqual([at]);
  });
});

describe("corrections", () => {
  async function enrolledOn(it: Phone, id: string) {
    const counted = householdRecord(id);
    const enrolled = enrollmentRecord(id, counted.body.beneficiary_id);
    await it.sendAll([counted, enrolled]);
    return { counted, enrolled };
  }

  it("change what was taken down, until somebody verified them", async () => {
    const id = await programme();
    const it = await registered();
    const { enrolled } = await enrolledOn(it, id);
    const before = await h.pool.query<{ token: string }>(
      "SELECT national_id_token AS token FROM beneficiaries",
    );
    const fixed = { ...enrolled, body: { ...enrolled.body, national_id: "990000124" } };
    const [outcome] = await it.sendAll([fixed], { base: 1 });
    expect(outcome).toMatchObject({ outcome: "applied", revision: 2 });
    const after = await h.pool.query<{ token: string; checked: Date | null }>(
      "SELECT national_id_token AS token, duplicates_checked_at AS checked FROM beneficiaries",
    );
    expect(after.rows[0]?.token).not.toBe(before.rows[0]?.token);
    expect(h.values.get(after.rows[0]?.token ?? "")).toBe("990000124");
    expect(await audited("enrollment.corrected")).toHaveLength(1);

    await h.pool.query("UPDATE beneficiaries SET verified_by = 'someone', status = 'verified'");
    const late = { ...fixed, body: { ...fixed.body, national_id: "990000125" } };
    const [held] = await it.sendAll([late], { base: 2 });
    expect(held).toMatchObject({
      outcome: "held",
      hold_reason: "late_correction",
      problem: "not_correctable",
    });
    expect(h.values.get(after.rows[0]?.token ?? "")).toBe("990000124");
  });

  it("answer a request to correct, and whoever asked still releases them", async () => {
    const id = await programme();
    const it = await registered();
    const { counted, enrolled } = await enrolledOn(it, id);
    const beneficiary = counted.body.beneficiary_id;
    expect((await h.decide(h.verifier, beneficiary, "return")).http).toBe(200);
    const asked = await it.changes(undefined, (c) => c.people.some((p) => p.needs_correction));
    expect(asked.people).toContainEqual(
      expect.objectContaining({ beneficiary_id: beneficiary, needs_correction: true }),
    );
    const fixed = { ...enrolled, body: { ...enrolled.body, date_of_birth: "1987-06-15" } };
    await it.sendAll([fixed], { base: 1 });
    const answered = await it.changes(asked.cursor, (c) => c.people.length > 0);
    expect(answered.people).toEqual([
      expect.objectContaining({
        beneficiary_id: beneficiary,
        status: "on_hold",
        needs_correction: false,
      }),
    ]);
    // Nobody is sent to call them for this.
    expect(await count("back_checks")).toBe(0);
  });

  it("of a household change where it is and how many live there", async () => {
    const id = await programme();
    const it = await registered();
    const counted = householdRecord(id);
    await it.sendAll([counted]);
    const fixed = { ...counted, body: { ...counted.body, members: 7 } };
    expect((await it.sendAll([fixed], { base: 1 }))[0]?.revision).toBe(2);
    const { rows } = await h.pool.query<{ members: number }>("SELECT members FROM households");
    expect(rows).toEqual([{ members: 7 }]);
  });
});

describe("a conflict", () => {
  it("is the same record changed on two phones: held for a person, and nothing overwritten", async () => {
    const id = await programme();
    const [a, b] = [await registered(), await registered()];
    const counted = householdRecord(id);
    await a.sendAll([counted]);
    const onA = { ...counted, body: { ...counted.body, members: 6 } };
    const onB = { ...counted, body: { ...counted.body, members: 8 } };
    expect((await a.sendAll([onA], { base: 1 }))[0]?.outcome).toBe("applied");
    const [held] = await b.sendAll([onB], { base: 1 });
    expect(held).toMatchObject({
      outcome: "held",
      hold_reason: "conflict",
      problem: "made_from_an_older_revision",
    });
    const members = async () =>
      (await h.pool.query<{ members: number }>("SELECT members FROM households")).rows[0]?.members;
    expect(await members()).toBe(6);

    const list = (await h.call(h.verifier, "GET", `/programmes/${id}/held`)) as unknown as {
      held: { revision_id: string; base_revision: number; current_revision: number }[];
    };
    expect(list.held).toEqual([
      expect.objectContaining({
        revision_id: held?.revision_id,
        base_revision: 1,
        current_revision: 2,
      }),
    ]);
    // Both phones hear of it.
    const seen = await a.changes(undefined, (c) => c.records[0]?.changes.length === 3);
    expect(seen.records[0]?.changes.map((c) => c.hold_reason)).toEqual([null, null, "conflict"]);

    const decide = (who: Who, decision: string) =>
      h.call(who, "POST", `/held/${held?.revision_id ?? ""}/decisions`, {
        decision,
        reason: "The second visit counted the cousins",
      });
    expect(
      (await decide({ role: "verifier", id: h.officer.id ?? "field_officer" }, "apply")).http,
    ).toBe(403);
    expect(await decide(h.verifier, "apply")).toMatchObject({
      http: 200,
      outcome: "applied",
      revision: 3,
    });
    expect(await members()).toBe(8);
    expect(await decide(h.verifier, "apply")).toMatchObject({ http: 409, code: "not_held" });
    expect(await audited("field_record.released")).toHaveLength(1);
  });

  it("can be thrown away instead", async () => {
    const id = await programme();
    const [a, b] = [await registered(), await registered()];
    const counted = householdRecord(id);
    await a.sendAll([counted]);
    await a.sendAll([{ ...counted, body: { ...counted.body, members: 6 } }], { base: 1 });
    const [held] = await b.sendAll([{ ...counted, body: { ...counted.body, members: 8 } }], {
      base: 1,
    });
    const answer = await h.call(h.manager, "POST", `/held/${held?.revision_id ?? ""}/decisions`, {
      decision: "discard",
      reason: "Counted twice by mistake",
    });
    expect(answer).toMatchObject({ http: 200, outcome: "discarded" });
    const changes = (
      await b.changes(undefined, (c) => c.records[0]?.changes.length === 3)
    ).records[0]?.changes.map((c) => c.state);
    expect(changes).toEqual(["applied", "applied", "discarded"]);
  });
});

describe("a revoked phone", () => {
  it("has what it still sends quarantined, until a risk analyst decides", async () => {
    const id = await programme();
    const it = await registered();
    await h.call(h.officer, "POST", `/devices/${it.id}/revoke`, { reason: "Left on a bus" });
    const records = [householdRecord(id), householdRecord(id)];
    const outcomes = await it.sendAll(records);
    expect(outcomes.map((o) => [o.outcome, o.hold_reason])).toEqual([
      ["held", "quarantined"],
      ["held", "quarantined"],
    ]);
    expect(await count("beneficiaries")).toBe(0);
    const path = `/held/${outcomes[0]?.revision_id ?? ""}/decisions`;
    const reason = { decision: "apply", reason: "The officer had it with them all along" };
    expect((await h.call(h.verifier, "POST", path, reason)).http).toBe(403);
    expect(await h.call(h.analyst, "POST", path, reason)).toMatchObject({ outcome: "applied" });
    expect(await count("beneficiaries")).toBe(1);
  });
});

describe("changes down", () => {
  it("give a phone its programmes once, then only what changed, and the officer's own", async () => {
    const id = await programme();
    const it = await registered();
    // Or the programme may come down again later: at least once, and here once.
    await settled();
    const first = await it.changes();
    expect(first.programmes?.map((p) => p.programme_id)).toEqual([id]);
    expect(first.programmes?.[0]?.areas.map((a) => a.name)).toEqual(["Ugunja"]);
    const quiet = await it.changes(first.cursor);
    expect(quiet).toMatchObject({ programmes: null, people: [], records: [], more: false });

    const counted = householdRecord(id);
    await it.sendAll([counted]);
    const other = await registered({ role: "field_officer", id: "another" });
    await other.sendAll([householdRecord(id)]);
    const mine = await it.changes(quiet.cursor, (c) => c.records.length > 0);
    expect(mine.people.map((p) => p.beneficiary_id)).toEqual([counted.body.beneficiary_id]);
    expect(mine.records.map((r) => [r.record_id, r.revision])).toEqual([
      [counted.body.household_id, 1],
    ]);
    expect(mine.programmes).toBeNull();
  });

  it("never pass a change that was committed late", async () => {
    const id = await programme();
    const it = await registered();
    const [one, two] = [householdRecord(id), householdRecord(id)];
    await it.sendAll([one, two]);
    // From once both have come down: the feed waits for every older transaction
    // in the cluster, and in CI other suites have some open.
    const start = (await it.changes(undefined, (c) => c.people.length === 2)).cursor;
    const slow = await h.pool.connect();
    try {
      await slow.query("BEGIN");
      await slow.query("UPDATE beneficiaries SET version = version + 1 WHERE id = $1", [
        one.body.beneficiary_id,
      ]);
      await h.pool.query("UPDATE beneficiaries SET version = version + 1 WHERE id = $1", [
        two.body.beneficiary_id,
      ]);
      const meanwhile = await it.changes(start);
      expect(meanwhile.people).toEqual([]);
      await slow.query("COMMIT");
    } finally {
      slow.release();
    }
    const after = await it.changes(start, (c) => c.people.length === 2);
    expect(after.people.map((p) => p.beneficiary_id).sort()).toEqual(
      [one.body.beneficiary_id, two.body.beneficiary_id].sort(),
    );
  });

  it("come in pages", async () => {
    const id = await programme();
    const it = await registered();
    await it.sendAll(Array.from({ length: 12 }, () => householdRecord(id)));
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 60 && seen.size < 12; page++) {
      const answer = (await h.call(
        h.officer,
        "GET",
        `/sync/changes?device_id=${it.id}&limit=5${cursor === undefined ? "" : `&cursor=${cursor}`}`,
      )) as unknown as Changes;
      for (const person of answer.people) seen.add(person.beneficiary_id);
      cursor = answer.cursor;
      if (!answer.more) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(seen.size).toBe(12);
  });

  it("let another phone of the officer's take their records, until they are verified", async () => {
    const id = await programme();
    const [a, b] = [await registered(), await registered()];
    const counted = householdRecord(id);
    await a.sendAll([counted]);
    const record = (await b.changes(undefined, (c) => c.records.length > 0)).records[0];
    const path = `/sync/records/${record?.revision_id ?? ""}`;
    const taken = (await h.call(h.officer, "GET", `${path}?device_id=${b.id}`)) as unknown as {
      payload: string;
    };
    expect(JSON.parse(taken.payload)).toEqual(counted);
    expect(h.fileStore.reads.at(-1)?.reason).toContain(b.id);
    const stranger = await registered({ role: "field_officer", id: "another" });
    const theirs = await h.call(stranger.officer, "GET", `${path}?device_id=${stranger.id}`);
    expect(theirs.http).toBe(404);
    await h.pool.query("UPDATE beneficiaries SET verified_by = 'someone'");
    expect((await h.call(h.officer, "GET", `${path}?device_id=${b.id}`)).http).toBe(404);
  });
});

describe("files", () => {
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  async function upload(it: Phone, programmeId: string, bytes: Buffer, kind = "photo") {
    const file = {
      id: uuidV7(),
      type: kind === "photo" ? "image/jpeg" : "image/png",
      bytes: bytes.length,
      sha256: sha(bytes),
    };
    const started = (await h.call(h.officer, "POST", "/sync/files", {
      device_id: it.id,
      file_id: file.id,
      programme_id: programmeId,
      kind,
      content_type: file.type,
      size: bytes.length,
      sha256: file.sha256,
    })) as unknown as { missing: number[] };
    for (const n of started.missing) {
      await h.call(h.officer, "PUT", `/sync/files/${file.id}/parts/${String(n)}`, {
        device_id: it.id,
        data: bytes.subarray(n * 262_144, (n + 1) * 262_144).toString("base64"),
      });
    }
    return file;
  }

  it("go to whose they are, before their record or after, and the same photo is noticed", async () => {
    const id = await programme();
    const it = await registered();
    const photo = Buffer.alloc(300_000, 7);
    const signature = Buffer.from("a signature, drawn");
    const kept = await upload(it, id, photo);
    const evidence = await upload(it, id, signature, "consent_evidence");
    const first = householdRecord(id, { consent: h.consent({ evidence_sha256: evidence.sha256 }) });
    first.photo = kept;
    first.evidence = evidence;
    await it.sendAll([first]);
    // The same photo again, for another family, sent before its record.
    const again = await upload(it, id, photo);
    const second = householdRecord(id);
    second.photo = again;
    await it.sendAll([second]);

    const { rows } = await h.pool.query<{ token: string | null }>(
      "SELECT evidence_token AS token FROM consents WHERE beneficiary_id = $1",
      [first.body.beneficiary_id],
    );
    expect(rows[0]?.token).toMatch(/^tok_file_/);
    const { rows: told } = await h.pool.query<{ id: string; same: string[] }>(
      `SELECT payload->'payload'->>'beneficiary_id' AS id,
              ARRAY(SELECT jsonb_array_elements_text(payload->'payload'->'same_photo')) AS same
         FROM outbox WHERE payload->>'type' = 'registry.photo_checked' ORDER BY seq`,
    );
    expect(told).toEqual([
      { id: first.body.beneficiary_id, same: [] },
      { id: second.body.beneficiary_id, same: [first.body.beneficiary_id] },
    ]);
  });

  it("that are not the one the record names are nobody's", async () => {
    const id = await programme();
    const it = await registered();
    const kept = await upload(it, id, Buffer.alloc(1000, 1));
    const record = householdRecord(id);
    record.photo = { ...kept, sha256: "cd".repeat(32) };
    await it.sendAll([record]);
    expect(await count("beneficiary_photos")).toBe(0);
  });

  it("come again from where they were cut off", async () => {
    const id = await programme();
    const it = await registered();
    const bytes = Buffer.alloc(600_000, 3);
    const body = {
      device_id: it.id,
      file_id: uuidV7(),
      programme_id: id,
      kind: "photo",
      content_type: "image/jpeg",
      size: bytes.length,
      sha256: sha(bytes),
    };
    const started = (await h.call(h.officer, "POST", "/sync/files", body)) as unknown as {
      missing: number[];
    };
    expect(started.missing).toEqual([0, 1, 2]);
    await h.call(h.officer, "PUT", `/sync/files/${body.file_id}/parts/1`, {
      device_id: it.id,
      data: bytes.subarray(262_144, 524_288).toString("base64"),
    });
    const resumed = (await h.call(h.officer, "POST", "/sync/files", body)) as unknown as {
      missing: number[];
    };
    expect(resumed.missing).toEqual([0, 2]);
  });
});
