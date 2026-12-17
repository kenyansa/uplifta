// Gifts in KES, paid by M-Pesa. Daraja is a stand-in.
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { TEST_PHONE, daraja } from "../src/daraja.ts";
import { darajaFrom } from "../src/server.ts";
import { startFakeDaraja, type FakeDaraja } from "./fake-daraja.ts";
import { startDonations, type TestDonations } from "./helpers.ts";

const PHONE_ENDING = TEST_PHONE.slice(-9);
const keys = {
  consumerKey: "key",
  consumerSecret: "x",
  shortcode: "174379",
  passkey: "p",
  initiator: { name: "testapi", password: "not the real one" },
};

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
  await svc.pool.query("UPDATE refunds SET check_after = NULL");
  safaricom.reversals.length = 0;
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

it("cannot give monthly", async () => {
  const donor = { id: "donor-1", roles: ["donor"] };
  const monthly = await svc.give(donor, { ...KES, schedule: "monthly" });
  expect([monthly.status, monthly.body.code]).toEqual([422, "monthly_not_supported"]);
});

describe("an M-Pesa gift goes back", () => {
  const approver = { id: "finance-1", roles: ["finance_approver"] };
  const refund = (id: string) =>
    svc.call(approver, "POST", `/donations/${id}/refund`, { reason: "Given by mistake" });
  async function paid(receipt = `U${Math.random().toString(36).slice(2, 11).toUpperCase()}`) {
    const id = await prompted();
    safaricom.donorAnswers(id, 0);
    expect(await svc.deliver(safaricom.callback(id, { receipt }))).toBe(200);
    return { id, receipt };
  }
  /** Paid, and asked back. */
  async function asked() {
    const gift = await paid();
    // Safaricom soon forgets the prompt, and could not tell about a refund anyway.
    safaricom.faults.push({ match: /stkpushquery/, times: 9, when: "before", how: "500" });
    const answer = await refund(gift.id);
    expect([answer.status, answer.body.status]).toEqual([200, "refund_pending"]);
    return gift;
  }
  const status = async (id: string) => (await svc.see(id)).status;

  it("by its receipt, and is refunded when M-Pesa says so", async () => {
    const { id, receipt } = await asked();
    expect(safaricom.reversals).toHaveLength(1);
    expect(safaricom.reversals[0]).toMatchObject({
      CommandID: "TransactionReversal",
      TransactionID: receipt,
      Amount: "1500",
      ReceiverParty: "174379",
      RecieverIdentifierType: "11",
      Initiator: "testapi",
    });
    expect(await status(id)).toBe("refund_pending");

    // However often it comes, it is booked once.
    for (let n = 0; n < 3; n++) expect(await svc.deliver(safaricom.reversed())).toBe(200);
    expect(await status(id)).toBe("refunded");
    expect(await kinds(id)).toEqual(["donation.succeeded", "donation.refunded"]);
    expect((await svc.eventsOf(id))[1]?.payload).toMatchObject({
      gateway_reference: `R${receipt}`,
      amount: money(150_000n, "KES"),
      fee_returned: money(0n, "KES"),
    });
    await svc.later();
    expect(safaricom.reversals).toHaveLength(1);
    expect(svc.lines.join()).not.toMatch(/cbs_|not the real one|John Doe/);
  });

  it("a callback that was lost: it is asked for again, and M-Pesa says it is done", async () => {
    const { id, receipt } = await asked();
    await svc.later();
    expect(safaricom.reversals.map((one) => one["TransactionID"])).toEqual([receipt, receipt]);
    expect(await status(id)).toBe("refund_pending");
    expect(await svc.deliver(safaricom.reversed("R000001"))).toBe(200);
    // The first answer after all.
    expect(await svc.deliver(safaricom.reversed())).toBe(200);
    expect(await status(id)).toBe("refunded");
    const events = await svc.eventsOf(id);
    expect(events.map(({ type }) => type)).toEqual(["donation.succeeded", "donation.refunded"]);
    expect(events[1]?.payload).toMatchObject({ amount: money(150_000n, "KES") });
  });

  it.each([1, 21, 2001, 8006, "NEW"])(
    "result %s proves nothing about an earlier request, so the money stays held",
    async (code) => {
      const { id } = await asked();
      expect(await svc.deliver(safaricom.reversed(code))).toBe(200);
      expect(await status(id)).toBe("refund_pending");
      expect(errors().join()).toContain("has not gone through yet");
      await svc.later();
      expect(safaricom.reversals).toHaveLength(2);
      await svc.deliver(safaricom.reversed());
      expect(await status(id)).toBe("refunded");
    },
  );

  it.each(["R000002", 2012])("result %s: it never will, so it is a gift again", async (code) => {
    const { id } = await asked();
    expect(await svc.deliver(safaricom.reversed(code))).toBe(200);
    expect(await status(id)).toBe("succeeded");
    expect(await kinds(id)).toEqual(["donation.succeeded", "donation.refund_failed"]);
  });

  it("Safaricom's silence leaves it pending", async () => {
    const { id } = await paid();
    safaricom.faults.push({ match: /reversal/, times: 1, when: "after", how: "hang" });
    expect((await refund(id)).body.status).toBe("refund_pending");
    await svc.later();
    expect(safaricom.reversals).toHaveLength(2);
    await svc.deliver(safaricom.reversed("R000001"));
    expect(await status(id)).toBe("refunded");
  });

  it("one that is open after a day is reported", async () => {
    const { id } = await asked();
    await svc.pool.query("UPDATE refunds SET created_at = now() - interval '25 h'");
    await svc.later();
    expect(errors().join()).toContain("a refund is still open after a day");
    expect(await status(id)).toBe("refund_pending");
  });

  it("only the address of this refund is believed, and only for what it is for", async () => {
    const { id } = await asked();
    const real = safaricom.reversed();
    const [, , , refundId = "", secret = ""] = real.url.split("/");
    const payment = safaricom.callback(id).url.split("/").at(-1) ?? "";
    for (const url of [
      `/webhooks/daraja/${refundId}/cbs_${"0".repeat(64)}`,
      `/webhooks/daraja/${refundId}/${payment}`,
      `/webhooks/daraja/${id}/${secret}`,
      `/webhooks/daraja/${id}/${payment}`,
    ]) {
      expect(await svc.deliver({ ...real, url }), url).toBe(400);
    }
    expect(await svc.deliver(safaricom.reversed(0, "lots"))).toBe(400);
    expect(await status(id)).toBe("refund_pending");
  });

  it("without a receipt it cannot, and the donor's request goes to a person", async () => {
    const donor = { id: "donor-2", roles: ["donor"] };
    const { body } = await svc.give(donor, KES);
    const id = body.donation_id;
    await svc.call(donor, "POST", `/donations/${id}/confirm`, { phone: TEST_PHONE });
    safaricom.donorAnswers(id, 0);
    // Its callback was lost, and the status query tells no receipt.
    await svc.later();
    expect((await svc.see(id, donor)).status).toBe("succeeded");
    const no = await refund(id);
    expect([no.status, no.body.code]).toEqual([409, "refund_not_supported"]);
    const see = await svc.call(donor, "GET", `/donations/${id}/refund-request`);
    expect(JSON.stringify(see.body)).toContain('"method"');
    expect(safaricom.reversals).toEqual([]);
  });

  it("not without an address to be called back at, nor without an operator", () => {
    const gateway = (change: object) =>
      daraja({ ...keys, callbackBaseUrl: "https://uplifta.example", ...change });
    const payment = { receipt: "UGR7XK2P1M" };
    expect(gateway({}).refundable(payment)).toBe(true);
    expect(gateway({ callbackBaseUrl: undefined }).refundable(payment)).toBe(false);
    expect(gateway({ initiator: undefined }).refundable(payment)).toBe(false);
  });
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
