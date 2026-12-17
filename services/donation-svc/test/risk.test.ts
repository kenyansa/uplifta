// When risk-svc is asked about a gift, what it is told, and what its answer
// does. Its own rules are tested in risk-svc.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CLIENT_NETWORK } from "@uplifta/auth";
import { uuidV7 } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { TEST_PHONE, daraja } from "../src/daraja.ts";
import { nextDueDonation } from "../src/monthly.ts";
import { payPal } from "../src/paypal.ts";
import { RiskUnclear, httpRisk, type RiskQuestion } from "../src/risk.ts";
import { startFakeDaraja, type FakeDaraja } from "./fake-daraja.ts";
import { startFakePayPal, type FakePayPal } from "./fake-paypal.ts";
import { startDonations, type TestDonations } from "./helpers.ts";

let paypal: FakePayPal;
let safaricom: FakeDaraja;
let svc: TestDonations;
beforeAll(async () => {
  [paypal, safaricom] = await Promise.all([startFakePayPal(), startFakeDaraja()]);
  svc = await startDonations(inject("pgUrl"), {
    paypal: payPal({
      clientId: "id",
      clientSecret: "x",
      webhookId: "WH-1",
      baseUrl: paypal.baseUrl,
    }),
    daraja: daraja({
      consumerKey: "key",
      consumerSecret: "x",
      shortcode: "174379",
      passkey: "p",
      callbackBaseUrl: "https://uplifta.example",
      initiator: undefined,
      baseUrl: safaricom.baseUrl,
    }),
  });
});
afterAll(async () => {
  await svc.close();
  paypal.close();
  safaricom.close();
});
beforeEach(async () => {
  await svc.pool.query("UPDATE donations SET check_after = NULL");
  await svc.pool.query("UPDATE screenings SET check_after = NULL");
  svc.risk.asked.length = 0;
  svc.risk.down = false;
  svc.risk.decide = () => "allow";
  svc.lines.length = 0;
  paypal.moved.captures = 0;
  safaricom.pushes.length = 0;
});

const LARGE = { amount: { amount_minor: "80000", currency: "GBP" }, donor_name: "Ana Large" };
const HASH = /^[A-Za-z0-9_-]{43}$/;
const from = (network: string) => ({ [CLIENT_NETWORK]: network });
const asked = (id: string, stage: "gift" | "payment") =>
  svc.risk.asked.filter((question) => question.donationId === id && question.stage === stage);

/** A guest's gift, paid with a card as far as `confirm`. */
async function pay(gift: object = {}, card?: Parameters<FakePayPal["enterCard"]>[1]) {
  const { body } = await svc.give("guest", gift);
  const id = body.donation_id;
  paypal.enterCard(id, card);
  return { id, after: (await svc.confirm(id)).body };
}

describe("risk-svc is asked", () => {
  it("when a gift is made and again before the money is taken, with hashes only", async () => {
    let capturesWhenAsked = -1;
    svc.risk.decide = ({ stage }) => {
      if (stage === "payment") capturesWhenAsked = paypal.moved.captures;
      return "allow";
    };
    const { body } = await svc.give(
      "guest",
      { receipt_email: "Ana+gifts@Example.org" },
      undefined,
      from("203.0.113.7"),
    );
    const id = body.donation_id;
    paypal.enterCard(id);
    await svc.confirm(id, "guest", from("203.0.113.7"));
    expect(capturesWhenAsked).toBe(0);
    expect(paypal.moved.captures).toBe(1);

    const [gift] = asked(id, "gift");
    const [payment] = asked(id, "payment");
    expect(gift).toMatchObject({
      method: "card",
      amount: money(1200n, "GBP"),
      instrument: null,
      fullName: null,
      late: false,
    });
    expect(payment?.network).toBe(gift?.network);
    expect(payment?.email).toBe(gift?.email);
    for (const value of [payment?.network, payment?.email, payment?.instrument]) {
      expect(value).toMatch(HASH);
    }
    // Once answered, not even the hashes are kept here.
    const { rows } = await svc.pool.query<{ row: string }>(
      "SELECT s::text AS row FROM screenings s WHERE donation_id = $1",
      [id],
    );
    expect(rows).toHaveLength(2);
    for (const { row } of rows) expect(row).not.toContain(payment?.network);
  });

  it("with one fingerprint for a card, whoever uses it, and others for other cards", async () => {
    const fingerprint = async (card: Parameters<FakePayPal["enterCard"]>[1]) =>
      asked((await pay({}, card)).id, "payment")[0]?.instrument;
    const card = { bin: "40055192", last_digits: "0004", expiry: "2030-12" };
    const one = await fingerprint({ ...card, name: "Ana" });
    expect(one).toMatch(HASH);
    // PayPal gives six, seven or eight of the first digits.
    expect(await fingerprint({ ...card, bin: "400551", name: "Bob" })).toBe(one);
    for (const other of [{ bin: "48687190" }, { last_digits: "1368" }, { expiry: "2031-12" }]) {
      expect(await fingerprint({ ...card, ...other })).not.toBe(one);
    }
  });

  it("about the phone before M-Pesa rings it, however the number is written", async () => {
    const KES = { amount: { amount_minor: "150000", currency: "KES" } };
    const prompt = async (phone: string) => {
      const id = (await svc.give("guest", KES)).body.donation_id;
      await svc.call("guest", "POST", `/donations/${id}/confirm`, { phone });
      return asked(id, "payment")[0];
    };
    const first = await prompt(TEST_PHONE);
    expect(first).toMatchObject({
      method: "mpesa",
      instrument: expect.stringMatching(HASH) as string,
    });
    expect((await prompt("0708 374 149"))?.instrument).toBe(first?.instrument);
    expect(safaricom.pushes).toHaveLength(2);

    svc.risk.decide = ({ stage }) => (stage === "payment" ? "block" : "allow");
    await prompt(TEST_PHONE);
    expect(safaricom.pushes).toHaveLength(2);
  });

  it("for the name on the list only when the gift is large", async () => {
    const small = await pay({ donor_name: "Ana Small" }, { name: "Ana Small" });
    expect(
      [...asked(small.id, "gift"), ...asked(small.id, "payment")].map((q) => q.fullName),
    ).toEqual([null, null]);
    const large = await pay(LARGE, { name: "A. LARGE" });
    expect(asked(large.id, "gift")[0]?.fullName).toBe("Ana Large");
    expect(asked(large.id, "payment")[0]?.fullName).toBe("A. LARGE");
  });

  it("at every try, when the bank refuses a card and the donor takes another", async () => {
    const { body } = await svc.give("guest");
    const id = body.donation_id;
    paypal.faults.push({ match: /\/capture$/, when: "before", how: "refuse", times: 1 });
    paypal.enterCard(id, { last_digits: "1111" });
    expect((await svc.confirm(id)).body.status).toBe("requires_action");
    paypal.enterCard(id, { last_digits: "2222" });
    expect((await svc.confirm(id)).body.status).toBe("processing");
    const [first, second, ...more] = asked(id, "payment");
    expect(more).toEqual([]);
    expect(second?.screeningId).not.toBe(first?.screeningId);
    expect(second?.instrument).not.toBe(first?.instrument);
    const [declined] = await svc.eventsOf(id);
    expect(declined?.payload).toMatchObject({ screening_id: first?.screeningId });
  });

  it("not about the monthly charge of a card that was let through before", async () => {
    const donor = { id: "monthly-risk", roles: ["donor"] };
    const { body } = await svc.give(donor, { schedule: "monthly" });
    paypal.enterCard(body.donation_id);
    await svc.confirm(body.donation_id, donor);
    await svc.deliver(paypal.captureWebhook(body.donation_id));
    await svc.pool.query(
      "UPDATE monthly_gifts SET charge_on = current_date, period = current_date + 1",
    );
    svc.risk.decide = () => "block";
    const next = (await nextDueDonation(svc.pool)) ?? "";
    await svc.later();
    expect((await svc.see(next, donor)).status).toBe("processing");
    expect(svc.risk.asked.filter(({ donationId }) => donationId === next)).toEqual([]);
  });
});

describe("a blocked gift", () => {
  it("ends before PayPal hears of it, and the donor is not told which rule it was", async () => {
    svc.risk.decide = () => "block";
    const orders = paypal.orders.size;
    const key = randomUUID();
    const { status, body } = await svc.give("guest", {}, key);
    expect(status).toBe(201);
    expect(body).toMatchObject({ status: "failed", failure_code: "not_accepted" });
    expect((await svc.give("guest", {}, key)).body).toEqual(body);
    expect(paypal.orders.size).toBe(orders);
  });

  it("is not charged when the card is what is wrong", async () => {
    svc.risk.decide = ({ stage }) => (stage === "payment" ? "block" : "allow");
    const { id, after } = await pay();
    expect(after).toMatchObject({ status: "failed", failure_code: "not_accepted" });
    await svc.confirm(id);
    await svc.later();
    expect(paypal.moved.captures).toBe(0);
    // Our own no is not the bank's: it must not count as a declined card.
    expect(await svc.eventsOf(id)).toEqual([]);
  });
});

it("has the bank check the card's owner when risk-svc says so", async () => {
  const plain = await svc.give("guest");
  expect(paypal.find(plain.body.donation_id).verification).toBe("SCA_WHEN_REQUIRED");
  svc.risk.decide = ({ stage }) => (stage === "gift" ? "verify" : "allow");
  const { id, after } = await pay({}, { shift: "POSSIBLE" });
  expect(paypal.find(id).verification).toBe("SCA_ALWAYS");
  expect(after.status).toBe("processing");
});

describe("a declined card", () => {
  it("is announced with the question it had passed", async () => {
    const { id } = await pay({}, { name: "CCREJECT-REFUSED" });
    await svc.deliver(paypal.captureWebhook(id));
    await svc.deliver(paypal.captureWebhook(id));
    const events = await svc.eventsOf(id);
    expect(events.map(({ type }) => type)).toEqual(["donation.payment_declined"]);
    expect(events[0]?.payload).toMatchObject({
      screening_id: asked(id, "payment")[0]?.screeningId,
      failure_code: "processor_5100",
    });
  });

  it("is announced when its owner did not pass the bank's check, not when they gave up", async () => {
    const failed = await pay({}, { shift: "NO" });
    expect((await svc.eventsOf(failed.id)).map(({ type }) => type)).toEqual([
      "donation.payment_declined",
    ]);
    const open = await pay({}, { challenge: true });
    expect(open.after.failure_code).toBe("not_approved");
    expect(await svc.eventsOf(open.id)).toEqual([]);
  });
});

describe("while risk-svc is down", () => {
  it("an ordinary gift goes ahead, and is asked about later with how it ended", async () => {
    svc.risk.down = true;
    const { id, after } = await pay({ receipt_email: "late@example.org" });
    expect(after.status).toBe("processing");
    await svc.deliver(paypal.captureWebhook(id));
    await svc.later();
    expect((await svc.see(id)).status).toBe("succeeded");

    svc.risk.down = false;
    svc.risk.decide = () => "block";
    await svc.later();
    expect(asked(id, "gift")).toMatchObject([{ late: true, payment: null }]);
    expect(asked(id, "payment")).toMatchObject([{ late: true, payment: "paid" }]);
    expect(asked(id, "payment")[0]?.instrument).toMatch(HASH);
    expect(asked(id, "payment")[0]?.email).toBe(asked(id, "gift")[0]?.email);
    // Nothing takes a paid gift back on a rule's word.
    expect((await svc.see(id)).status).toBe("succeeded");
    expect(svc.lines.join("")).toContain("would have been blocked");
    await svc.later();
    expect(asked(id, "payment")).toHaveLength(1);
  });

  it("a large gift waits, and can be made when it is back", async () => {
    svc.risk.down = true;
    const key = randomUUID();
    const refused = await svc.give("guest", LARGE, key);
    expect([refused.status, refused.body.code]).toEqual([503, "try_again_later"]);
    svc.risk.down = false;
    const { status, body } = await svc.give("guest", LARGE, key);
    expect([status, body.status]).toEqual([201, "requires_action"]);

    svc.risk.down = true;
    paypal.enterCard(body.donation_id);
    expect((await svc.confirm(body.donation_id)).body).toMatchObject({
      status: "requires_action",
      failure_code: "try_later",
    });
    expect(paypal.moved.captures).toBe(0);
    svc.risk.down = false;
    expect((await svc.confirm(body.donation_id)).body.status).toBe("processing");
    expect(paypal.moved.captures).toBe(1);
  });
});

it("wants a name for a large gift, and keeps it nowhere", async () => {
  const { amount } = LARGE;
  const without = await svc.give("guest", { amount });
  expect([without.status, without.body.code]).toEqual([422, "donor_name_required"]);
  expect((await svc.give("guest", { ...LARGE, donor_name: " - " })).status).toBe(400);
  const key = randomUUID();
  const name = "Quenby Unstored";
  const { body } = await svc.give("guest", { amount, donor_name: name }, key);
  expect((await svc.give("guest", LARGE, key)).status).toBe(422);
  paypal.enterCard(body.donation_id, { name });
  await svc.confirm(body.donation_id, "guest", from("203.0.113.99"));
  const stored = [...svc.lines, JSON.stringify(await svc.see(body.donation_id))];
  for (const table of ["donations", "donors", "screenings", "outbox"]) {
    const { rows } = await svc.pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
    stored.push(...rows.map(({ row }) => row));
  }
  expect(stored.join("\n")).not.toMatch(/Quenby|203\.0\.113/);
});

describe("the call to risk-svc", () => {
  const question: RiskQuestion = {
    screeningId: uuidV7(),
    stage: "gift",
    donationId: uuidV7(),
    donorId: uuidV7(),
    method: "card",
    amount: money(100n, "GBP"),
    network: null,
    email: null,
    instrument: null,
    fullName: null,
    late: false,
    payment: null,
  };
  const answering = async (status: number, body: string) => {
    const server = createServer((_, response) => {
      response.writeHead(status, { "content-type": "application/json" }).end(body);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const risk = httpRisk({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      token: () => Promise.resolve("t"),
      timeoutMs: 500,
    });
    try {
      return await risk.screen(question);
    } finally {
      server.close();
    }
  };

  it("takes only a clear yes for a yes", async () => {
    expect(await answering(200, '{"outcome":"allow","rules":[]}')).toBe("allow");
    for (const [status, body] of [
      [500, '{"outcome":"allow"}'],
      [400, "{}"],
      [200, '{"outcome":"maybe"}'],
      [200, "oops"],
    ] as const) {
      await expect(answering(status, body)).rejects.toThrow(RiskUnclear);
    }
  });
});
