// Grievances (§9.2 KYB-7, ADR-0013, D40–D43).
import { STAFF_ROLES } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startHarness, type Harness, type Who } from "./harness.ts";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => h.clear());

const PHONE = "+254712000001";
const verifier: Who = { role: "verifier", id: "vera" };
const analyst: Who = { role: "risk_analyst", id: "rafiki" };
const integrity: Who = { role: "integrity_officer", id: "imani" };
const auditor: Who = { role: "auditor", id: "aud" };

/** Somebody approved to be paid in a cycle, whose payout number is `phone`. */
async function approved(phone = PHONE) {
  const at = await h.programme();
  const house = h.household();
  const id = house.beneficiary_id;
  await h.call(h.officer, "POST", `/programmes/${at}/households`, house);
  await h.call(h.officer, "POST", `/programmes/${at}/enrollments`, h.enrollment(id));
  // How somebody gets here is in kyb.test.ts and eligibility.test.ts.
  await h.pool.query("UPDATE beneficiaries SET status = 'approved' WHERE id = $1", [id]);
  // Everything about them settled, as for anybody approved.
  await h.pool.query(
    "UPDATE review_reasons SET closed_at = now(), closed_by = 'test' WHERE beneficiary_id = $1",
    [id],
  );
  await h.pool.query("DELETE FROM back_checks WHERE beneficiary_id = $1", [id]);
  const token = `tok_phone_${uuidV7().replaceAll("-", "")}`;
  h.values.set(token, phone);
  await h.pool.query(
    `INSERT INTO agents (id, country, public_key, status, proposed_by, approved_by)
     VALUES ('agent-ke-1', 'KE', 'key', 'approved', 'one', 'two') ON CONFLICT DO NOTHING`,
  );
  await h.pool.query(
    `INSERT INTO payout_instruments (id, beneficiary_id, country, rail, number_token, agent_id)
     VALUES ($1, $2, 'KE', 'mpesa-ke', $3, 'agent-ke-1')`,
    [uuidV7(), id, token],
  );
  const cycle = uuidV7();
  const made = await h.call(h.manager, "POST", `/programmes/${at}/cycles`, {
    cycle_id: cycle,
    name: "January 2027",
    amount: { amount_minor: "300000", currency: "KES" },
    pay_on: "2027-01-15",
  });
  expect(made.http).toBe(201);
  return { id, cycle };
}

interface Reply {
  http: number;
  code?: string;
  grievance_id: string;
  number: string;
  holding: boolean;
  country?: string;
  beneficiary?: unknown;
}
async function asNotify(method: "POST", url: string, payload: object): Promise<Reply> {
  const token = await h.auth.serviceToken("notify-svc", "registry-svc");
  const response = await h.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  return { http: response.statusCode, ...response.json<Omit<Reply, "http">>() };
}
const file = (fields: object = {}) =>
  asNotify("POST", "/grievances", {
    channel: "ussd",
    source_id: `ATUid_${uuidV7()}`,
    phone: PHONE,
    kind: "not_received",
    words: "The money for January did not come",
    ...fields,
  });
const statusOf = async (id: string) => (await h.person(id)).status;
/** Whether payout-svc, asking just before it sends, would pay them now. */
async function payable(id: string, cycle: string) {
  const token = await h.auth.serviceToken("payout-svc", "registry-svc");
  const response = await h.app.inject({
    method: "GET",
    url: `/cycles/${cycle}/payees/${id}`,
    headers: { authorization: `Bearer ${token}` },
  });
  return response.json<{ payee: object | null }>().payee !== null;
}
const read = (who: Who, id: string) => h.call(who, "GET", `/grievances/${id}`);
const take = async (who: Who, id: string) =>
  h.call(who, "POST", `/grievances/${id}/take`, { version: (await read(who, id)).version });
const resolve = async (who: Who, id: string) =>
  h.call(who, "POST", `/grievances/${id}/resolve`, {
    version: (await read(who, id)).version,
    resolution: "Called them; the agent had the wrong number",
  });
async function told(type: string) {
  const { rows } = await h.pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload->'payload' AS payload FROM outbox WHERE payload->>'type' = $1 ORDER BY seq`,
    [type],
  );
  return rows.map(({ payload }) => payload);
}

describe("who calls", () => {
  const ask = (phone: string) => asNotify("POST", "/callers", { phone });

  it("is the beneficiary whose payout number it is, and is told their status", async () => {
    const { id } = await approved();
    expect(await ask(PHONE)).toMatchObject({
      http: 200,
      country: "KE",
      beneficiary: { id, status: "approved", language: "sw" },
    });
  });

  it("is nobody for a number we do not know, or that two people share", async () => {
    expect(await ask("+254799000000")).toMatchObject({ country: "KE", beneficiary: null });
    await approved();
    await approved();
    expect(await ask(PHONE)).toMatchObject({ beneficiary: null });
  });

  it("is refused for a country without programmes", async () => {
    expect(await ask("+447700900123")).toMatchObject({ http: 422, code: "not_our_country" });
  });
});

describe("filing", () => {
  it("about money that did not come holds their payouts at once, once however often it is sent", async () => {
    const { id, cycle } = await approved();
    expect(await payable(id, cycle)).toBe(true);
    const sourceId = "ATUid_session-1";
    const first = await file({ source_id: sourceId });
    expect(first).toMatchObject({ http: 201, holding: true });
    expect(first.number).toMatch(/^G[2-9A-HJ-NP-Z]{6}$/);
    expect(await statusOf(id)).toBe("on_hold");
    expect(await payable(id, cycle)).toBe(false);
    const again = await file({ source_id: sourceId, words: "Something else this time" });
    expect(again).toMatchObject({ http: 200, number: first.number });
    expect((await h.pool.query("SELECT FROM grievances")).rowCount).toBe(1);
    expect(await told("grievance.changed")).toEqual([
      {
        grievance_id: first.grievance_id,
        kind: "not_received",
        channel: "ussd",
        country: "KE",
        status: "open",
        beneficiary_id: id,
        holding: true,
      },
    ]);
    // Nobody needs to call them back for it: whoever resolves it looks into it.
    expect((await h.pool.query("SELECT FROM back_checks")).rowCount).toBe(0);
  });

  it.each(["wrong_person", "money_taken"])("about %s holds them too", async (kind) => {
    const { id } = await approved();
    expect(await file({ kind })).toMatchObject({ holding: true });
    expect(await statusOf(id)).toBe("on_hold");
  });

  it.each(["other", "staff_misconduct"])("about %s holds nobody by itself", async (kind) => {
    const { id } = await approved();
    expect(await file({ kind })).toMatchObject({ http: 201, holding: false });
    expect(await statusOf(id)).toBe("approved");
  });

  it("from a number that is nobody's is kept, linked to nobody", async () => {
    const filed = await file({ phone: "+254799000000" });
    expect(filed).toMatchObject({ http: 201, holding: false });
    const seen = await read(verifier, filed.grievance_id);
    expect(seen).toMatchObject({ beneficiary_id: null, country: "KE", holding: false });
  });

  it("holds nobody who is not to be paid", async () => {
    const { id } = await approved();
    await h.pool.query("UPDATE beneficiaries SET status = 'verified' WHERE id = $1", [id]);
    expect(await file()).toMatchObject({ holding: false });
    expect(await statusOf(id)).toBe("verified");
  });

  it("keeps their words in the vault, and no number or words anywhere here", async () => {
    await approved();
    const words = "Agent Kamau Quillfeather kept 500 shillings";
    const filed = await file({ kind: "staff_misconduct", words });
    const one = await read(integrity, filed.grievance_id);
    expect(one.words_token).toMatch(/^tok_allegation_/);
    expect(h.values.get(one.words_token ?? "")).toBe(words);
    const other = await file({ words: "My money did not come, Achieng" });
    expect((await read(verifier, other.grievance_id)).words_token).toMatch(
      /^tok_grievance_/,
    );
    const { rows } = await h.pool.query<{ row: string }>(
      "SELECT g::text AS row FROM grievances g UNION ALL SELECT o::text FROM outbox o",
    );
    const everything = JSON.stringify(rows) + h.lines.join("");
    for (const secret of ["Quillfeather", "Achieng", "712000001"]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("is for notify-svc alone", async () => {
    for (const url of ["/grievances", "/callers"]) {
      const found = await whoMayCall(h.auth, "registry-svc", async (headers) => {
        return (await h.app.inject({ method: "POST", url, headers, payload: {} })).statusCode;
      });
      expect(found, url).toEqual({ users: [], services: ["notify-svc"], anonymous: false });
    }
  });
});

describe("resolving", () => {
  it("lifts the hold it put on, and only that; a general release cannot", async () => {
    const { id, cycle } = await approved();
    const filed = (await file()).grievance_id;
    expect(await h.decide(analyst, id, "release")).toMatchObject({
      http: 409,
      code: "grievance_open",
    });
    expect(await take(verifier, filed)).toMatchObject({ status: "taken", owner: "vera" });
    expect(await resolve(analyst, filed)).toMatchObject({ http: 403, code: "not_owner" });
    expect(await resolve(verifier, filed)).toMatchObject({
      status: "resolved",
      holding: false,
      resolved_by: "vera",
    });
    expect(await statusOf(id)).toBe("approved");
    expect(await payable(id, cycle)).toBe(true);
    const events = await told("grievance.changed");
    expect(events.map((event) => [event["status"], event["holding"]])).toEqual([
      ["open", true],
      ["taken", true],
      ["resolved", false],
    ]);
  });

  it("leaves them on hold while something else still holds them", async () => {
    const { id } = await approved();
    const one = (await file()).grievance_id;
    const two = (await file({ kind: "money_taken" })).grievance_id;
    await take(verifier, one);
    await resolve(verifier, one);
    expect(await statusOf(id)).toBe("on_hold");
    await take(verifier, two);
    await resolve(verifier, two);
    expect(await statusOf(id)).toBe("approved");
  });

  it("a grievance that did not hold them can, once whoever took it decides so", async () => {
    const { id } = await approved();
    const filed = (await file({ kind: "other" })).grievance_id;
    const hold = async (who: Who) =>
      h.call(who, "POST", `/grievances/${filed}/hold`, {
        version: (await read(who, filed)).version,
        reason: "They say the agent asked for money",
      });
    expect(await hold(verifier)).toMatchObject({ http: 409, code: "wrong_status" });
    await take(verifier, filed);
    expect(await hold(verifier)).toMatchObject({ holding: true });
    expect(await statusOf(id)).toBe("on_hold");
    expect(await hold(verifier)).toMatchObject({ http: 409, code: "already_holding" });
    await resolve(verifier, filed);
    expect(await statusOf(id)).toBe("approved");
  });

  it("cannot be done twice from one version", async () => {
    await approved();
    const filed = (await file()).grievance_id;
    const { version } = await read(verifier, filed);
    const at = (who: Who) => h.call(who, "POST", `/grievances/${filed}/take`, { version });
    const [one, two] = await Promise.all([at(verifier), at(analyst)]);
    expect([one.http, two.http].sort()).toEqual([200, 409]);
  });
});

describe("who sees what (D41)", () => {
  it("handlers see grievances but never allegations; integrity officers only allegations", async () => {
    const { id } = await approved();
    const ordinary = (await file()).grievance_id;
    const allegation = (await file({ kind: "staff_misconduct" })).grievance_id;
    const listed = async (who: Who) =>
      (await h.call(who, "GET", "/grievances")).grievances.map((each) => each.grievance_id);
    expect(await listed(verifier)).toEqual([ordinary]);
    expect(await listed(analyst)).toEqual([ordinary]);
    expect(await listed(integrity)).toEqual([allegation]);
    expect(await read(verifier, allegation)).toMatchObject({ http: 404 });
    expect(await read(integrity, ordinary)).toMatchObject({ http: 404 });
    const blind = await h.call(verifier, "POST", `/grievances/${allegation}/take`, { version: 1 });
    expect(blind).toMatchObject({ http: 404 });
    expect(await read(integrity, allegation)).toMatchObject({ beneficiary_id: id, complete: true });
    const [event] = (await told("grievance.changed")).filter(
      (each) => each["grievance_id"] === allegation,
    );
    expect(event).toMatchObject({ kind: "staff_misconduct", beneficiary_id: null });
  });

  it("auditors see that grievances exist, and nothing more, not even whom they concern", async () => {
    const { id } = await approved();
    const allegation = (await file({ kind: "staff_misconduct" })).grievance_id;
    expect(await read(auditor, allegation)).toMatchObject({
      kind: "staff_misconduct",
      beneficiary_id: null,
      words_token: null,
      owner: null,
      complete: false,
    });
    const found = await h.call(auditor, "GET", `/grievances?beneficiary_id=${id}`);
    expect(found.grievances).toEqual([]);
    expect((await take(auditor, allegation)).http).toBe(403);
  });

  it("only where they work", async () => {
    await approved();
    const filed = (await file()).grievance_id;
    const elsewhere: Who = { ...verifier, countries: ["UG"] };
    expect(await read(elsewhere, filed)).toMatchObject({ http: 404 });
    expect((await h.call(elsewhere, "GET", "/grievances")).grievances).toEqual([]);
  });

  it("nobody else, admins included", async () => {
    const reading = await whoMayCall(h.auth, "registry-svc", async (headers) => {
      return (await h.app.inject({ method: "GET", url: "/grievances", headers })).statusCode;
    });
    const readers = ["verifier", "risk_analyst", "auditor", "integrity_officer"];
    expect(reading).toEqual({
      users: STAFF_ROLES.filter((role) => readers.includes(role)),
      services: [],
      anonymous: false,
    });
    const handling = await whoMayCall(h.auth, "registry-svc", async (headers) => {
      const url = `/grievances/${uuidV7()}/take`;
      return (await h.app.inject({ method: "POST", url, headers, payload: {} })).statusCode;
    });
    expect(handling.users).toEqual(
      STAFF_ROLES.filter((role) =>
        ["verifier", "risk_analyst", "integrity_officer"].includes(role),
      ),
    );
  });
});
