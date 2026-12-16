import { randomUUID } from "node:crypto";
import { events, uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { checkDisputes } from "../src/jobs.ts";
import { mayCharge, payPal } from "../src/paypal.ts";
import { payPalFrom } from "../src/server.ts";
import { startFakePayPal, type FakePayPal } from "./fake-paypal.ts";
import { startDonations, type TestDonations } from "./helpers.ts";

let paypal: FakePayPal;
let svc: TestDonations;
beforeAll(async () => {
  paypal = await startFakePayPal();
  svc = await startDonations(inject("pgUrl"), {
    paypal: payPal({
      clientId: "id",
      clientSecret: "x",
      webhookId: "WH-1",
      baseUrl: paypal.baseUrl,
      timeoutMs: 400,
    }),
  });
});
afterAll(async () => {
  await svc.close();
  paypal.close();
});
beforeEach(() => {
  paypal.faults.length = 0;
  paypal.calls.length = 0;
  paypal.moved.captures = 0;
  paypal.moved.refunds = 0;
  svc.lines.length = 0;
});

const donor = { id: "donor-1", roles: ["donor"] };
const approver = { id: "finance-1", roles: ["finance_approver"] };
const reason = { reason: "The donor asked for it back" };

/** A guest's gift, with a card entered and the payment sent. */
async function pay(card?: Parameters<FakePayPal["enterCard"]>[1], gift: object = {}) {
  const { body } = await svc.give("guest", gift);
  paypal.enterCard(body.donation_id, card);
  await svc.confirm(body.donation_id);
  return body.donation_id;
}
/** A gift that PayPal has told us is paid. */
async function paid(gift: object = {}) {
  const id = await pay(undefined, gift);
  expect(await svc.deliver(paypal.captureWebhook(id))).toBe(204);
  return id;
}
const refund = (
  id: string,
  who: Parameters<typeof svc.call>[0] = approver,
  body: object = reason,
) => svc.call(who, "POST", `/donations/${id}/refund`, body);
const kinds = async (id: string) => (await svc.eventsOf(id)).map((event) => event.type);

describe("a card gift", () => {
  it("is paid when the webhook says so, not before, and is announced with its fee", async () => {
    const { status, body } = await svc.give("guest", {
      restriction: { kind: "country", country: "MW" },
    });
    expect(status).toBe(201);
    expect(body).toMatchObject({ status: "requires_action", receipt_number: null });
    expect(body.gateway_order).toBe(paypal.find(body.donation_id).id);

    paypal.enterCard(body.donation_id);
    expect((await svc.confirm(body.donation_id)).body.status).toBe("processing");
    expect(await kinds(body.donation_id)).toEqual([]);

    expect(await svc.deliver(paypal.captureWebhook(body.donation_id))).toBe(204);
    const after = await svc.see(body.donation_id);
    expect(after).toMatchObject({
      status: "succeeded",
      gateway_order: null,
      card: { brand: "VISA", last4: "0004" },
      receipt_number: expect.stringMatching(/^UPL-\d{4}-\d{6}$/) as string,
    });
    expect((await svc.eventsOf(body.donation_id)).map((event) => event.payload)).toMatchObject([
      {
        donation_id: body.donation_id,
        amount: { amount: 1200n, currency: "GBP" },
        fee: { amount: 88n, currency: "GBP" },
        restriction: { kind: "country", country: "MW" },
        receipt_number: after.receipt_number,
      },
    ]);
  });

  it("one webhook, five times, also all at once: one payment announced", async () => {
    const id = await pay();
    const webhook = paypal.captureWebhook(id);
    const statuses = await Promise.all([1, 2, 3, 4, 5].map(() => svc.deliver(webhook)));
    for (let n = 0; n < 5; n++) statuses.push(await svc.deliver(webhook));
    expect(new Set(statuses)).toEqual(new Set([204]));
    expect(await kinds(id)).toEqual(["donation.succeeded"]);
  });

  it("without any webhook, is found by asking", async () => {
    const id = await pay();
    await svc.later();
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(await kinds(id)).toEqual(["donation.succeeded"]);
  });

  it("declined: failed, with a reason, and announced as that", async () => {
    const id = await pay({ name: "CCREJECT-BANK_ERROR" });
    await svc.deliver(paypal.captureWebhook(id));
    expect(await svc.see(id)).toMatchObject({
      status: "failed",
      failure_code: "processor_5100",
      receipt_number: null,
    });
    expect(await kinds(id)).toEqual(["donation.payment_declined"]);
  });

  it("with 3-D Secure not passed, no money is taken, and the donor can try again", async () => {
    const id = await pay({ shift: "NO" });
    expect(await svc.see(id)).toMatchObject({
      status: "requires_action",
      failure_code: "authentication_failed",
    });
    expect(paypal.moved.captures).toBe(0);
    paypal.enterCard(id, { shift: "POSSIBLE" });
    expect((await svc.confirm(id)).body.status).toBe("processing");
    expect(paypal.moved.captures).toBe(1);
  });

  it("with the 3-D Secure question still open, it cannot be skipped", async () => {
    const id = await pay({ challenge: true });
    expect(await svc.see(id)).toMatchObject({
      status: "requires_action",
      failure_code: "not_approved",
    });
    expect(paypal.moved.captures).toBe(0);
  });

  it("confirmed before any card was entered: still waiting for the donor", async () => {
    const { body } = await svc.give("guest");
    expect((await svc.confirm(body.donation_id)).body).toMatchObject({
      status: "requires_action",
      failure_code: "not_approved",
    });
  });

  it("in yen, which has no decimals", async () => {
    const id = await paid({ amount: { amount_minor: "1200", currency: "JPY" } });
    expect(paypal.find(id).amount.value).toBe("1200");
    const [event] = await svc.eventsOf(id);
    expect(event?.payload).toMatchObject({ amount: { amount: 1200n }, fee: { amount: 98n } });
  });

  it("left alone for a day, is canceled and can no longer be paid", async () => {
    const { body } = await svc.give("guest");
    await svc.later();
    paypal.enterCard(body.donation_id);
    expect((await svc.confirm(body.donation_id)).body.status).toBe("canceled");
    expect(paypal.moved.captures).toBe(0);
  });

  it("paid another amount than agreed: never booked, and loud", async () => {
    const id = await pay();
    const [capture] = paypal.find(id).captures;
    if (capture) capture.amount = { ...capture.amount, value: "1.00" };
    expect(await svc.deliver(paypal.captureWebhook(id))).toBe(500);
    expect((await svc.see(id)).status).toBe("processing");
    expect(await kinds(id)).toEqual([]);
    await svc.pool.query("UPDATE donations SET check_after = NULL WHERE id = $1", [id]);
  });

  it("canceled here but paid there: not swept under the carpet", async () => {
    const id = await pay();
    await svc.pool.query("UPDATE donations SET status = 'canceled' WHERE id = $1", [id]);
    expect(await svc.deliver(paypal.captureWebhook(id))).toBe(500);
    expect(svc.lines.join()).toContain("paid, but not expected to be");
    await svc.pool.query("UPDATE donations SET check_after = NULL WHERE id = $1", [id]);
  });
});

describe("the same request twice", () => {
  it("one key makes one gift, also all at once, and not for another amount", async () => {
    const key = randomUUID();
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => svc.give("guest", {}, key)));
    expect(new Set(all.map(({ status }) => status))).toEqual(new Set([201]));
    expect(new Set(all.map(({ body }) => body.donation_id)).size).toBe(1);
    expect(new Set(all.map(({ body }) => body.gateway_order)).size).toBe(1);
    const other = await svc.give("guest", { amount: { amount_minor: "9", currency: "JPY" } }, key);
    expect(other.status).toBe(422);
    const reused = await svc.give(
      "guest",
      { schedule: "one_off", amount: { amount_minor: "1300", currency: "GBP" } },
      key,
    );
    expect(reused.body.code).toBe("idempotency_key_reused");
    // The key is the caller's own.
    expect((await svc.give(donor, {}, key)).body.donation_id).not.toBe(all[0]?.body.donation_id);
  });

  it("ten clicks on Donate take the money once", async () => {
    const { body } = await svc.give("guest");
    paypal.enterCard(body.donation_id);
    await Promise.all(Array.from({ length: 10 }, () => svc.confirm(body.donation_id)));
    expect(paypal.moved.captures).toBe(1);
    expect(paypal.calls.filter((call) => call.endsWith("/capture"))).toHaveLength(1);
    // PayPal would not take it twice anyway. We must not even ask.
    const { rows } = await svc.pool.query<{ action: string }>(
      `SELECT payload->'payload'->>'action' AS action FROM outbox
       WHERE topic = 'audit.events' AND message_key = $1`,
      [body.donation_id],
    );
    expect(rows.filter(({ action }) => action === "donation.processing")).toHaveLength(1);
  });
});

describe("when PayPal fails", () => {
  it("preparing a gift: 503, and the same request finishes it later", async () => {
    paypal.faults.push({ match: /orders$/, when: "after", how: "500", times: 3 });
    const key = randomUUID();
    expect((await svc.give("guest", {}, key)).status).toBe(503);
    const { body } = await svc.give("guest", {}, key);
    expect(body.status).toBe("requires_action");
  });

  it("a single 500 while paying is tried again, and pays once", async () => {
    paypal.faults.push({ match: /capture$/, when: "after", how: "500", times: 1 });
    const id = await pay();
    expect(paypal.moved.captures).toBe(1);
    await svc.deliver(paypal.captureWebhook(id));
    expect((await svc.see(id)).status).toBe("succeeded");
  });

  it("no answer, though the money was taken: processing, then found by asking", async () => {
    paypal.faults.push({ match: /capture$/, when: "after", how: "hang", times: 1 });
    const id = await pay();
    expect((await svc.see(id)).status).toBe("processing");
    await svc.later();
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(paypal.moved.captures).toBe(1);
  });

  it("no answer, and nothing was done: paid at the next look, once", async () => {
    paypal.faults.push({ match: /capture$/, when: "before", how: "hang", times: 1 });
    const id = await pay();
    expect((await svc.see(id)).status).toBe("processing");
    expect(paypal.moved.captures).toBe(0);
    await svc.later();
    await svc.later();
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(paypal.moved.captures).toBe(1);
  });
});

describe("refunds", () => {
  it("give the whole gift back once, however often they are asked for", async () => {
    const id = await paid();
    const all = await Promise.all([1, 2, 3].map(() => refund(id)));
    expect(all.map(({ status }) => status)).toEqual([200, 200, 200]);
    await refund(id);
    await svc.deliver(paypal.captureWebhook(id));
    expect(paypal.moved.refunds).toBe(1);
    expect((await svc.see(id)).status).toBe("refunded");
    const [, back, ...more] = await svc.eventsOf(id);
    expect(back).toMatchObject({
      type: "donation.refunded",
      payload: { amount: { amount: 1200n }, fee_returned: { amount: 0n } },
    });
    expect(more).toEqual([]);
  });

  it("are for finance approvers, with a reason", async () => {
    const id = await paid();
    for (const role of ["donor", "finance_maker", "admin", "auditor"]) {
      expect((await refund(id, { id: "x", roles: [role] })).status, role).toBe(403);
    }
    expect((await refund(id, "guest")).status).toBe(403);
    expect((await refund(id, approver, {})).status).toBe(400);
    expect(paypal.moved.refunds).toBe(0);
  });

  it("no answer: asked again later with the same id, given back once", async () => {
    const id = await paid();
    paypal.faults.push({ match: /refund$/, when: "after", how: "hang", times: 1 });
    expect((await refund(id)).body.status).toBe("refund_pending");
    await svc.later();
    expect((await svc.see(id)).status).toBe("refunded");
    expect(paypal.moved.refunds).toBe(1);
  });

  it("made in PayPal's own dashboard are found too, in parts", async () => {
    const id = await paid();
    paypal.refundThere(id, "5.00");
    await svc.deliver(paypal.captureWebhook(id));
    expect((await svc.see(id)).status).toBe("succeeded");
    // What is left can still go back, and no more than that.
    await refund(id);
    expect((await svc.see(id)).status).toBe("refunded");
    const amounts = (await svc.eventsOf(id))
      .filter((event) => event.type === "donation.refunded")
      .map((event) => event.payload.amount.amount);
    expect(amounts).toEqual([500n, 700n]);
  });

  it("not for a gift that was never paid", async () => {
    const { body } = await svc.give("guest");
    expect((await refund(body.donation_id)).body.code).toBe("not_refundable");
    expect((await refund(uuidV7())).status).toBe(404);
  });
});

describe("disputes", () => {
  const closed = async (id: string) =>
    (await svc.eventsOf(id)).find((event) => event.type === "donation.dispute_closed")?.payload;

  it("take the gift out of the books; winning brings it back", async () => {
    const id = await paid();
    const dispute = paypal.dispute(id);
    for (let n = 0; n < 5; n++) await svc.deliver(dispute.webhook());
    expect((await svc.see(id)).status).toBe("disputed");
    expect(await kinds(id)).toEqual(["donation.succeeded", "donation.disputed"]);
    expect((await refund(id)).body.code).toBe("not_refundable");
    dispute.resolve("RESOLVED_SELLER_FAVOUR");
    for (let n = 0; n < 5; n++) await svc.deliver(dispute.webhook());
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(await kinds(id)).toHaveLength(3);
    expect(await closed(id)).toMatchObject({ outcome: "won", reinstated: { amount: 1200n } });
  });

  it("lost: the money is gone, and taken only once though PayPal also shows a refund", async () => {
    const id = await paid();
    const dispute = paypal.dispute(id);
    await svc.deliver(dispute.webhook());
    paypal.refundThere(id, "12.00");
    await svc.deliver(paypal.captureWebhook(id));
    dispute.resolve("RESOLVED_BUYER_FAVOUR");
    await svc.deliver(dispute.webhook());
    expect((await svc.see(id)).status).toBe("refunded");
    expect(await kinds(id)).toEqual([
      "donation.succeeded",
      "donation.disputed",
      "donation.dispute_closed",
    ]);
    expect(await closed(id)).toMatchObject({ outcome: "lost", reinstated: { amount: 0n } });
  });

  it("won, but partly refunded meanwhile: only the rest comes back", async () => {
    const id = await paid();
    const dispute = paypal.dispute(id);
    await svc.deliver(dispute.webhook());
    paypal.refundThere(id, "5.00");
    await svc.deliver(paypal.captureWebhook(id));
    dispute.resolve("CANCELED_BY_BUYER");
    await svc.deliver(dispute.webhook());
    expect(await closed(id)).toMatchObject({ reinstated: { amount: 700n } });
    expect((await svc.see(id)).status).toBe("succeeded");
    // The rest can still be refunded.
    await refund(id);
    expect((await svc.see(id)).status).toBe("refunded");
  });

  it("whose webhooks were all lost are found by the daily look", async () => {
    const id = await paid();
    const dispute = paypal.dispute(id, "4.00");
    dispute.resolve("ACCEPTED");
    await checkDisputes(svc.engine);
    await checkDisputes(svc.engine);
    expect(await kinds(id)).toEqual([
      "donation.succeeded",
      "donation.disputed",
      "donation.dispute_closed",
    ]);
    expect((await svc.see(id)).status).toBe("succeeded");
  });

  it("with an ending PayPal has not used before stay open: nobody guesses about money", async () => {
    const id = await paid();
    const dispute = paypal.dispute(id);
    await svc.deliver(dispute.webhook());
    dispute.resolve("SOMETHING_NEW");
    expect(await svc.deliver(dispute.webhook())).toBe(503);
    expect((await svc.see(id)).status).toBe("disputed");
  });
});

describe("webhooks", () => {
  it("that PayPal did not sign change nothing", async () => {
    const id = await pay();
    const real = paypal.captureWebhook(id);
    const { "paypal-transmission-sig": _, ...unsigned } = real.headers;
    for (const webhook of [
      { ...real, body: real.body.replace("COMPLETED", "REFUNDED") },
      { ...real, body: `${real.body} ` },
      { ...real, body: "nonsense" },
      { ...real, headers: unsigned },
    ]) {
      expect(await svc.deliver(webhook)).toBe(400);
    }
    expect((await svc.see(id)).status).toBe("processing");
  });

  it("only say where to look: what they claim is not believed", async () => {
    const id = await pay({ name: "CCREJECT-BANK_ERROR" });
    const { headers, body } = paypal.captureWebhook(id);
    expect(body).toContain("DECLINED");
    await svc.deliver({ headers, body });
    expect((await svc.see(id)).status).toBe("failed");
  });

  it("about other things, or other people's payments, are accepted and ignored", async () => {
    const id = await pay();
    const order = paypal.find(id);
    order.custom_id = uuidV7();
    expect(await svc.deliver(paypal.captureWebhook(order.custom_id))).toBe(204);
    order.custom_id = "not ours";
    expect(await svc.deliver(paypal.captureWebhook("not ours"))).toBe(204);
  });

  it("come through the gateway only", async () => {
    const response = await svc.app.inject({
      method: "POST",
      url: "/webhooks/paypal",
      payload: "{}",
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("what donors may do", () => {
  it("see their own gifts and nobody else's", async () => {
    const { body } = await svc.give(donor);
    const other = { id: "donor-2", roles: ["donor"] };
    expect((await svc.see(body.donation_id, donor)).status).toBe("requires_action");
    for (const who of [other, "guest"] as const) {
      const path = `/donations/${body.donation_id}`;
      expect((await svc.call(who, "GET", path)).status).toBe(404);
      expect((await svc.call(who, "POST", `${path}/confirm`)).status).toBe(404);
    }
    const list = async (who: typeof donor) =>
      (await svc.call(who, "GET", "/donations")).body as unknown as { donations: unknown[] };
    expect((await list(donor)).donations).not.toHaveLength(0);
    expect((await list(other)).donations).toHaveLength(0);
    expect((await svc.see(body.donation_id, approver)).status).toBe("requires_action");
  });

  it("give a sensible amount in a currency PayPal takes", async () => {
    for (const [amount_minor, currency, code] of [
      ["99", "GBP", "amount_out_of_range"],
      ["1000001", "USD", "amount_out_of_range"],
      ["-500", "GBP", "amount_out_of_range"],
      ["500", "KES", "amount_out_of_range"],
      ["25000100", "KES", "amount_out_of_range"],
      ["10050", "KES", "whole_shillings_only"],
      ["5000", "UGX", "currency_not_supported"],
    ]) {
      const answer = await svc.give("guest", { amount: { amount_minor, currency } });
      expect([answer.status, answer.body.code]).toEqual([422, code]);
    }
    expect(
      (await svc.give("guest", { amount: { amount_minor: 1200, currency: "GBP" } })).status,
    ).toBe(400);
  });
});

it("leaves a trail: each change names who did it, and no card or token is in logs or events", async () => {
  const id = await paid();
  await refund(id);
  const { rows } = await svc.pool.query<{ payload: unknown }>(
    "SELECT payload FROM outbox WHERE topic = 'audit.events' AND message_key = $1",
    [id],
  );
  const trail = rows
    .map(({ payload }) => events.parse(payload))
    .filter((event) => event.type === "audit.recorded")
    .map(({ payload }) => [payload.action, payload.actor.id, payload.reason]);
  expect(trail).toEqual(
    expect.arrayContaining([
      ["donation.created", "donation-svc", null],
      ["donation.requires_action", "donation-svc", null],
      ["donation.processing", "donation-svc", null],
      ["donation.succeeded", "donation-svc", null],
      ["donation.refund_requested", "finance-1", reason.reason],
      ["donation.refunded", "finance-1", reason.reason],
    ]),
  );
  expect(trail).toHaveLength(6);
  const all = await svc.pool.query<{ text: string }>(
    "SELECT string_agg(payload::text, ' ') AS text FROM outbox",
  );
  for (const secret of [...paypal.tokens.keys(), "0004"]) {
    expect(`${all.rows[0]?.text ?? ""} ${svc.lines.join()}`.includes(`"${secret}"`)).toBe(false);
  }
});

describe("3-D Secure results (PayPal's table)", () => {
  it.each([
    ["POSSIBLE", "Y", true],
    ["YES", "Y", true],
    ["NO", "Y", false],
    ["NO", "N", true],
    ["NO", "U", true],
    ["NO", "B", true],
    ["UNKNOWN", "U", false],
    ["UNKNOWN", "Y", false],
  ])("%s with enrolment %s: %s", (liability_shift, enrollment_status, expected) => {
    expect(mayCharge({ liability_shift, three_d_secure: { enrollment_status } })).toBe(expected);
  });
  it("with no verdict: not taken", () => {
    expect(mayCharge({})).toBe(false);
  });
});

it("talks to PayPal's sandbox only, and names settings that are missing", () => {
  const keys = { PAYPAL_CLIENT_ID: "a", PAYPAL_CLIENT_SECRET: "b" };
  expect(() => payPalFrom({ ...keys, PAYPAL_BASE_URL: "https://api-m.paypal.com" })).toThrow(
    /sandbox only/,
  );
  expect(() => payPalFrom({})).toThrow(/PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET/);
  expect(payPalFrom(keys).name).toBe("paypal");
});
