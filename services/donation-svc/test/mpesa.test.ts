// Gifts in KES, paid by M-Pesa. Daraja is a stand-in.
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { TEST_PHONE, daraja } from "../src/daraja.ts";
import { darajaFrom } from "../src/server.ts";
import { startFakeDaraja, type FakeDaraja } from "./fake-daraja.ts";
import { startDonations, type TestDonations } from "./helpers.ts";

const PHONE_ENDING = TEST_PHONE.slice(-9);
const keys = { consumerKey: "key", consumerSecret: "x", shortcode: "174379", passkey: "p" };

let safaricom: FakeDaraja;
let svc: TestDonations;
beforeAll(async () => {
  safaricom = await startFakeDaraja();
  svc = await startDonations(inject("pgUrl"), {
    daraja: daraja({
      ...keys,
      callbackBaseUrl: "https://uplifta.example",
      baseUrl: safaricom.baseUrl,
      timeoutMs: 400,
    }),
  });
});
afterAll(async () => {
  await svc.close();
  safaricom.close();
});
beforeEach(async () => {
  // What earlier tests left open would crowd out the gift under test.
  await svc.pool.query("UPDATE donations SET check_after = NULL");
  safaricom.pushes.length = 0;
  safaricom.bodies.length = 0;
  safaricom.faults.length = 0;
  svc.lines.length = 0;
});

const KES = { amount: { amount_minor: "150000", currency: "KES" } };
const create = async (gift: object = {}) =>
  (await svc.give("guest", { ...KES, ...gift })).body.donation_id;
const confirm = async (id: string, phone: string | undefined = TEST_PHONE) =>
  (await svc.call("guest", "POST", `/donations/${id}/confirm`, phone === "" ? {} : { phone })).body;
/** A gift whose donor has the prompt on their phone. */
async function prompted() {
  const id = await create();
  expect(await confirm(id)).toMatchObject({ status: "processing" });
  return id;
}
const kinds = async (id: string) => (await svc.eventsOf(id)).map((event) => event.type);
const errors = () => svc.lines.filter((line) => line.includes('"level":"error"'));

describe("an M-Pesa gift", () => {
  it("asks the donor's phone, and is paid when the callback says so", async () => {
    const { status, body } = await svc.give("guest", KES);
    expect(status).toBe(201);
    expect(body).toMatchObject({ status: "requires_action", gateway_order: null });
    expect(safaricom.pushes).toHaveLength(0);

    const id = body.donation_id;
    expect(await confirm(id, "0708 374 149")).toMatchObject({ status: "processing" });
    const [asked] = safaricom.bodies;
    expect(asked).toMatchObject({
      Amount: "1500",
      PhoneNumber: TEST_PHONE,
      PartyB: "174379",
      TransactionType: "CustomerPayBillOnline",
      AccountReference: `UPL${id.slice(-9).toUpperCase()}`,
    });
    expect(asked?.["AccountReference"]?.length).toBeLessThanOrEqual(12);
    expect(asked?.["Timestamp"]).toMatch(/^\d{14}$/);
    // Safaricom refuses addresses with its own names in them.
    expect(asked?.["CallBackURL"]).toMatch(/^https:\/\/uplifta\.example\/api\/webhooks\/daraja\//);
    expect(asked?.["CallBackURL"]).not.toMatch(/mpesa|safaricom/i);

    safaricom.donorAnswers(id, 0);
    expect(await svc.deliver(safaricom.callback(id, { receipt: "UGR7XK2P1M" }))).toBe(200);
    expect(await svc.see(id)).toMatchObject({
      status: "succeeded",
      mpesa_receipt: "UGR7XK2P1M",
      card: null,
    });
    const events = await svc.eventsOf(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "donation.succeeded",
      payload: {
        gateway: "daraja",
        method: "mpesa",
        gateway_reference: safaricom.find(id).merchant,
        amount: { amount: 150000n, currency: "KES" },
        fee: { amount: 0n, currency: "KES" },
      },
    });
  });

  it("is booked once, however often and at once the callback comes", async () => {
    const id = await prompted();
    safaricom.donorAnswers(id, 0);
    const callback = safaricom.callback(id);
    const answers = await Promise.all(Array.from({ length: 5 }, () => svc.deliver(callback)));
    for (let n = 0; n < 5; n++) answers.push(await svc.deliver(callback));
    expect(new Set(answers)).toEqual(new Set([200]));
    expect(await kinds(id)).toEqual(["donation.succeeded"]);
  });

  it.each([
    [1032, "canceled_by_donor"],
    [1037, "phone_unreachable"],
    [1, "insufficient_funds"],
    [2001, "wrong_pin"],
    [7777, "mpesa_7777"],
  ])("fails when the callback says %i", async (code, failure_code) => {
    const id = await prompted();
    safaricom.donorAnswers(id, code);
    expect(await svc.deliver(safaricom.callback(id))).toBe(200);
    expect(await svc.see(id)).toMatchObject({ status: "failed", failure_code });
    expect(await kinds(id)).toEqual(["donation.payment_declined"]);
  });
});

describe("a callback that never comes", () => {
  it("is made up for by the status query, and the late one then adds only the receipt", async () => {
    const id = await prompted();
    await svc.later();
    expect((await svc.see(id)).status).toBe("processing");

    safaricom.donorAnswers(id, 0);
    await svc.later();
    expect(await svc.see(id)).toMatchObject({ status: "succeeded", mpesa_receipt: null });

    const late = safaricom.callback(id, { receipt: "UGR7LATE01" });
    expect(await svc.deliver(late)).toBe(200);
    expect(await svc.deliver(late)).toBe(200);
    expect(await svc.see(id)).toMatchObject({ status: "succeeded", mpesa_receipt: "UGR7LATE01" });
    expect(await kinds(id)).toEqual(["donation.succeeded"]);
    expect(safaricom.pushes).toHaveLength(1);
  });

  it("also when the donor said no", async () => {
    const id = await prompted();
    safaricom.donorAnswers(id, 1032);
    await svc.later();
    expect(await svc.see(id)).toMatchObject({
      status: "failed",
      failure_code: "canceled_by_donor",
    });
  });

  it("is not asked about while the prompt can still be answered", async () => {
    const id = await prompted();
    const { rows } = await svc.pool.query<{ s: number }>(
      "SELECT extract(epoch FROM check_after - now())::int AS s FROM donations WHERE id = $1",
      [id],
    );
    expect(rows[0]?.s).toBeGreaterThan(80);
  });

  it("leaves the gift open when the query gives no clear answer", async () => {
    const id = await prompted();
    for (const [status, body] of [
      [500, { errorCode: "500.001.1001" }],
      [200, { fault: "rate limit" }],
      [200, { MerchantRequestID: "m", ResultCode: "31337" }],
    ] as const) {
      safaricom.answerNext(status, body);
      await svc.later();
      expect((await svc.see(id)).status).toBe("processing");
    }
    expect(errors().length).toBeGreaterThanOrEqual(3);
  });
});

describe("a donor is never asked twice for one gift", () => {
  it("when Safaricom's answer is lost: the callback still settles it", async () => {
    const id = await create();
    safaricom.faults.push({ match: /stkpush/, when: "after", how: "hang", times: 1 });
    expect(await confirm(id)).toMatchObject({ status: "processing" });
    expect(await confirm(id)).toMatchObject({ status: "processing" });
    for (let n = 0; n < 3; n++) await svc.later();
    expect(safaricom.pushes).toHaveLength(1);
    expect((await svc.see(id)).status).toBe("processing");

    safaricom.donorAnswers(id, 0);
    expect(await svc.deliver(safaricom.callback(id))).toBe(200);
    expect((await svc.see(id)).status).toBe("succeeded");
  });

  it("when an error leaves open whether the prompt was sent", async () => {
    for (const body of [{}, { errorCode: "500.003.02" }]) {
      const id = await create();
      safaricom.answerNext(500, body);
      expect(await confirm(id)).toMatchObject({ status: "processing" });
      await svc.later();
    }
    expect(safaricom.pushes).toHaveLength(0);
  });

  it("on a double click", async () => {
    const id = await create();
    await Promise.all([confirm(id), confirm(id), confirm(id)]);
    expect(safaricom.pushes).toHaveLength(1);
  });

  it("but may try again after a clear no", async () => {
    const id = await create();
    safaricom.answerNext(400, { errorCode: "400.002.02" });
    expect(await confirm(id)).toMatchObject({
      status: "requires_action",
      failure_code: "prompt_not_sent",
    });
    expect(await confirm(id)).toMatchObject({ status: "processing", failure_code: null });
    expect(safaricom.pushes).toHaveLength(1);
  });

  it("and when sign-in fails, or the token is too old, can try again", async () => {
    const id = await create();
    safaricom.expireTokens();
    expect(await confirm(id)).toMatchObject({ status: "requires_action" });
    safaricom.faults.push({ match: /oauth/, when: "before", how: "500", times: 1 });
    expect(await confirm(id)).toMatchObject({
      status: "requires_action",
      failure_code: "provider_unavailable",
    });
    expect(await confirm(id)).toMatchObject({ status: "processing" });
    expect(safaricom.pushes).toHaveLength(1);
  });

  it("a payment open for a day is reported, not given up", async () => {
    const id = await prompted();
    await svc.pool.query(
      "UPDATE donations SET created_at = now() - interval '25 hours' WHERE id = $1",
      [id],
    );
    await svc.later();
    expect((await svc.see(id)).status).toBe("processing");
    expect(errors().some((line) => line.includes("still open after a day"))).toBe(true);
  });
});

describe("a callback is believed only", () => {
  it("at the gift's own secret address", async () => {
    const [id, other] = [await prompted(), await prompted()];
    safaricom.donorAnswers(id, 0);
    const good = safaricom.callback(id);
    const secretOfOther = safaricom.callback(other).url.split("/").at(-1) ?? "";
    for (const url of [
      `/webhooks/daraja/${id}/cbs_${"0".repeat(64)}`,
      `/webhooks/daraja/${id}/x`,
      `/webhooks/daraja/${id}/${secretOfOther}`,
    ]) {
      expect(await svc.deliver({ ...good, url })).toBe(400);
    }
    expect((await svc.see(id)).status).toBe("processing");
  });

  it("about the prompt we sent", async () => {
    const [id, other] = [await prompted(), await prompted()];
    safaricom.donorAnswers(other, 0);
    const { body } = safaricom.callback(other);
    expect(await svc.deliver({ ...safaricom.callback(id), body })).toBe(500);
    expect((await svc.see(id)).status).toBe("processing");
    expect(errors().some((line) => line.includes("another payment"))).toBe(true);
  });

  it("with the amount we asked for, and then nothing else books it either", async () => {
    const id = await prompted();
    safaricom.donorAnswers(id, 0);
    for (const Amount of [1, 1500.5, 15000]) {
      expect(await svc.deliver(safaricom.callback(id, { Amount }))).toBe(500);
    }
    await svc.later();
    expect((await svc.see(id)).status).toBe("processing");
    expect(await kinds(id)).toEqual([]);
    expect(errors().length).toBeGreaterThan(0);
  });

  it("also when it is quicker than the answer to our own request", async () => {
    const [good, wrong] = [await create(), await create()];
    safaricom.meanwhile.push(() => {
      safaricom.donorAnswers(good, 0);
      return svc.deliver(safaricom.callback(good));
    });
    await confirm(good);
    expect((await svc.see(good)).status).toBe("succeeded");

    safaricom.meanwhile.push(() => {
      safaricom.donorAnswers(wrong, 0);
      return svc.deliver(safaricom.callback(wrong, { Amount: 1 }));
    });
    await confirm(wrong);
    await svc.later();
    expect((await svc.see(wrong)).status).toBe("processing");
    expect(await kinds(good)).toEqual(["donation.succeeded"]);
    expect(await kinds(wrong)).toEqual([]);
  });

  it("when it is whole", async () => {
    const id = await prompted();
    const good = safaricom.callback(id);
    for (const body of ["", "{", "{}", good.body.replace('"ResultCode":4999', '"ResultCode":0')]) {
      expect(await svc.deliver({ ...good, body })).toBe(400);
    }
    expect((await svc.see(id)).status).toBe("processing");
  });

  it("not when it takes back a gift that is booked", async () => {
    const id = await prompted();
    safaricom.donorAnswers(id, 0);
    await svc.deliver(safaricom.callback(id));
    safaricom.donorAnswers(id, 1032);
    expect(await svc.deliver(safaricom.callback(id))).toBe(200);
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(errors()).toHaveLength(1);
  });

  it("one receipt pays one gift", async () => {
    const [one, two] = [await prompted(), await prompted()];
    for (const id of [one, two]) safaricom.donorAnswers(id, 0);
    expect(await svc.deliver(safaricom.callback(one, { receipt: "UGRSAME001" }))).toBe(200);
    expect(await svc.deliver(safaricom.callback(two, { receipt: "UGRSAME001" }))).toBe(500);
    expect((await svc.see(two)).status).toBe("processing");
  });
});

describe("the donor's phone number", () => {
  it("is nowhere in the database or the logs, though Safaricom's id ends with it", async () => {
    const id = await prompted();
    expect(safaricom.find(id).checkout).toContain(PHONE_ENDING);
    safaricom.donorAnswers(id, 0);
    await svc.deliver(safaricom.callback(id));
    const { rows } = await svc.pool.query<{ all: string }>(
      `SELECT (SELECT json_agg(d) FROM donations d)::text || (SELECT json_agg(o) FROM outbox o)::text AS all`,
    );
    expect(rows[0]?.all).toContain(id);
    expect(rows[0]?.all).not.toContain(PHONE_ENDING);
    expect(svc.lines.join()).not.toContain(PHONE_ENDING);
    // Nor is the secret that a callback is believed by.
    expect(svc.lines.join()).not.toContain("cbs_");
  });

  it("must be Safaricom's test number: anyone else's phone would ring", async () => {
    const id = await create();
    for (const [phone, failure_code] of [
      ["", "phone_required"],
      ["0700000000", "test_phone_only"],
      ["2547083741490", "test_phone_only"],
      ["hello", "test_phone_only"],
    ]) {
      expect(await confirm(id, phone)).toMatchObject({ status: "requires_action", failure_code });
    }
    expect(safaricom.bodies).toHaveLength(0);
  });
});

it("cannot give monthly, nor be refunded from here", async () => {
  const donor = { id: "donor-1", roles: ["donor"] };
  const monthly = await svc.give(donor, { ...KES, schedule: "monthly" });
  expect([monthly.status, monthly.body.code]).toEqual([422, "monthly_not_supported"]);

  const id = await prompted();
  safaricom.donorAnswers(id, 0);
  await svc.deliver(safaricom.callback(id));
  const approver = { id: "finance-1", roles: ["finance_approver"] };
  const refund = await svc.call(approver, "POST", `/donations/${id}/refund`, {
    reason: "The donor asked for it back",
  });
  expect([refund.status, refund.body.code]).toEqual([409, "refund_not_supported"]);
  expect((await svc.see(id)).status).toBe("succeeded");
});

it("talks to the sandbox only, and names the settings that are missing", () => {
  const env = {
    DARAJA_CONSUMER_KEY: "a",
    DARAJA_CONSUMER_SECRET: "b",
    DARAJA_SHORTCODE: "c",
    DARAJA_PASSKEY: "d",
  };
  expect(() => darajaFrom({ ...env, DARAJA_BASE_URL: "https://api.safaricom.co.ke" })).toThrow(
    /sandbox only/,
  );
  expect(() => darajaFrom({ ...env, DARAJA_PASSKEY: " " })).toThrow(/DARAJA_PASSKEY/);
});
