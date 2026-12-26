// Who may have a gift back, and what is asked of the ledger and PayPal for it (ADR-0007).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidV7 } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { LedgerRefusal, LedgerUnclear, httpLedger } from "../src/ledger.ts";
import { payPal } from "../src/paypal.ts";
import { refundWindowFrom } from "../src/server.ts";
import { startFakePayPal, type FakePayPal } from "./fake-paypal.ts";
import { startDonations, type DonationBody, type TestDonations } from "./helpers.ts";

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
  paypal.moved.refunds = 0;
  svc.lines.length = 0;
  svc.ledger.down = false;
  svc.ledger.reserve = 0n;
  svc.ledger.holds.clear();
});

const donor = { id: "donor-1", roles: ["donor"] };
const approver = { id: "finance-1", roles: ["finance_approver"] };
const reason = "The donor asked us by phone";
const override = { reason, override_disbursed: true, coverage_source: "general_reserve" };

interface Ticket {
  refund_request_id: string;
  status: string;
  cause: string;
  reallocate_to: unknown;
}
interface Asked {
  donation: DonationBody;
  request: Ticket | null;
  code?: string;
}
async function paid(who: typeof donor | "guest" = donor) {
  const { body } = await svc.give(who);
  paypal.enterCard(body.donation_id);
  await svc.confirm(body.donation_id, who);
  expect(await svc.deliver(paypal.captureWebhook(body.donation_id))).toBe(204);
  return body.donation_id;
}
const ask = async (id: string, body: object = {}, who: typeof donor | "guest" = donor) => {
  const answer = await svc.call(who, "POST", `/donations/${id}/refund-request`, body);
  return { status: answer.status, body: answer.body as unknown as Asked };
};
const expectation = async (id: string) =>
  (await svc.call(donor, "GET", `/donations/${id}/refund-request`)).body as unknown as {
    refund: string;
    cause: string | null;
    until: string | null;
    request: Ticket | null;
  };
const order = (id: string, body: object = { reason }) =>
  svc.call(approver, "POST", `/donations/${id}/refund`, body);
const age = (id: string, hours: number) =>
  svc.pool.query(
    "UPDATE donations SET succeeded_at = now() - make_interval(hours => $2) WHERE id = $1",
    [id, hours],
  );
const kinds = async (id: string) => (await svc.eventsOf(id)).map((event) => event.type);

describe("a donor asks for their gift back", () => {
  it("with no programme yet: at once, within the window", async () => {
    const id = await paid();
    const before = await expectation(id);
    expect(before).toMatchObject({ refund: "now", cause: null, request: null });
    const left = new Date(before.until ?? "").getTime() - Date.now();
    expect(Math.round(left / 3_600_000)).toBe(48);

    const { status, body } = await ask(id);
    expect([status, body.donation.status, body.request]).toEqual([200, "refunded", null]);
    expect(paypal.moved.refunds).toBe(1);
    expect([...svc.ledger.holds.values()]).toMatchObject([
      { donationId: id, amount: { amount: 1200n }, coverage: null },
    ]);
    // A second click.
    expect((await ask(id)).body.donation.status).toBe("refunded");
    expect(paypal.moved.refunds).toBe(1);
    expect((await expectation(id)).refund).toBe("no");
  });

  it("after the window: a person decides", async () => {
    const id = await paid();
    await age(id, 49);
    expect(await expectation(id)).toMatchObject({ refund: "review", cause: "window_passed" });
    const { body } = await ask(id);
    expect(body.donation.status).toBe("succeeded");
    expect(body.request).toMatchObject({ status: "pending_admin_review", cause: "window_passed" });
    expect(paypal.moved.refunds).toBe(0);
  });

  it("with a programme that has not used it: at once, however long ago", async () => {
    const id = await paid();
    await age(id, 1000);
    svc.ledger.places.set(id, "not_started");
    expect(await expectation(id)).toMatchObject({ refund: "now", until: null });
    expect((await ask(id)).body.donation.status).toBe("refunded");
  });

  it.each(["pending", "disbursed"] as const)(
    "%s: no refund, one request for review, and a choice to help elsewhere",
    async (place) => {
      const id = await paid();
      svc.ledger.places.set(id, place);
      const answers = await Promise.all([ask(id), ask(id), ask(id)]);
      const tickets = new Set(answers.map(({ body }) => body.request?.refund_request_id));
      expect(tickets.size).toBe(1);
      expect(answers[0].body.request).toMatchObject({ cause: "disbursed", reallocate_to: null });

      const elsewhere = { kind: "country", country: "UG" };
      const { body } = await ask(id, { reallocate_to: elsewhere });
      expect(tickets.has(body.request?.refund_request_id)).toBe(true);
      expect(body.request?.reallocate_to).toEqual(elsewhere);
      // Asking again does not forget it.
      expect((await ask(id)).body.request?.reallocate_to).toEqual(elsewhere);
      expect(await kinds(id)).toEqual(["donation.succeeded"]);
      expect([paypal.moved.refunds, svc.ledger.holds.size]).toEqual([0, 0]);
    },
  );

  it("when a payout is quicker than they are: it becomes a request", async () => {
    const id = await paid();
    const usual = svc.ledger.disbursementOf.bind(svc.ledger);
    svc.ledger.disbursementOf = () => {
      svc.ledger.places.set(id, "pending");
      return Promise.resolve("not_started");
    };
    try {
      const { body } = await ask(id);
      expect(body.donation.status).toBe("succeeded");
      expect(body.request?.cause).toBe("disbursed");
      expect(paypal.moved.refunds).toBe(0);
    } finally {
      svc.ledger.disbursementOf = usual;
    }
  });

  it("only their own, and never as a guest who merely knows its id", async () => {
    const [mine, guests] = [await paid(), await paid("guest")];
    expect((await ask(mine, {}, { id: "donor-2", roles: ["donor"] })).status).toBe(404);
    expect((await ask(guests)).status).toBe(404);
    expect((await ask(guests, {}, "guest")).status).toBe(403);
    expect((await ask(mine, {}, approver)).status).toBe(403);
    expect((await ask(uuidV7())).status).toBe(404);
    expect(paypal.moved.refunds).toBe(0);
  });

  it("not before it is paid, and not elsewhere while it can simply go back", async () => {
    const { body } = await svc.give(donor);
    expect((await ask(body.donation_id)).body.code).toBe("not_refundable");
    const id = await paid();
    const elsewhere = { reallocate_to: { kind: "unrestricted" } };
    expect((await ask(id, elsewhere)).body.code).toBe("not_in_review");
  });
});

describe("finance refunds a gift", () => {
  it("any time while beneficiaries do not have it", async () => {
    const id = await paid();
    await age(id, 1000);
    svc.ledger.places.set(id, "not_started");
    expect((await order(id)).body.status).toBe("refunded");
  });

  it("that beneficiaries have: only with the override, a reason, and what covers it", async () => {
    const id = await paid();
    svc.ledger.places.set(id, "disbursed");
    await ask(id);
    expect(await order(id)).toMatchObject({ status: 409, body: { code: "gift_disbursed" } });
    for (const wrong of [
      { ...override, reason: undefined },
      { reason, override_disbursed: true },
      { reason, coverage_source: "general_reserve" },
      { ...override, coverage_source: "other_donors" },
    ]) {
      expect((await order(id, wrong)).status).toBe(400);
    }
    expect((await order(id, override)).body.code).toBe("insufficient_funds");
    expect((await svc.see(id, donor)).status).toBe("succeeded");
    expect(paypal.moved.refunds).toBe(0);

    svc.ledger.reserve = 1200n;
    expect((await order(id, override)).body.status).toBe("refunded");
    expect([...svc.ledger.holds.values()]).toMatchObject([{ coverage: "general_reserve" }]);
    // That answers the donor's request.
    expect((await expectation(id)).request?.status).toBe("approved");
  });

  it("or declines the request, and the donor sees why", async () => {
    const id = await paid();
    svc.ledger.places.set(id, "disbursed");
    const ticket = (await ask(id)).body.request?.refund_request_id ?? "";
    const list = (await svc.call(approver, "GET", "/refund-requests")).body as unknown as {
      refund_requests: Ticket[];
    };
    expect(list.refund_requests.map((one) => one.refund_request_id)).toContain(ticket);
    const decline = (who = approver) =>
      svc.call(who, "POST", `/refund-requests/${ticket}/decline`, { reason: "It has been paid" });
    expect((await decline({ id: "f", roles: ["finance_maker"] })).status).toBe(403);
    expect((await decline()).status).toBe(200);
    expect((await decline()).body.code).toBe("already_decided");
    expect((await expectation(id)).request).toMatchObject({
      status: "declined",
      decision_reason: "It has been paid",
    });
  });
});

it("an admin refunds nothing, also with the approver's role (§5.4)", async () => {
  const id = await paid();
  const root = { id: "root", roles: ["admin", "finance_approver"] };
  const answer = await svc.call(root, "POST", `/donations/${id}/refund`, { reason });
  expect([answer.status, answer.body.code]).toEqual([403, "admins_cannot_approve"]);
  expect([paypal.moved.refunds, svc.ledger.holds.size]).toEqual([0, 0]);
  expect((await svc.see(id, donor)).status).toBe("succeeded");
});

describe("between the ledger and PayPal", () => {
  it("PayPal is never asked before the ledger holds the money", async () => {
    const id = await paid();
    svc.ledger.down = true;
    // It was known to be refundable before the ledger went down.
    expect((await order(id)).body.status).toBe("refund_pending");
    await svc.later();
    expect(paypal.moved.refunds).toBe(0);
    expect((await ask(id)).body.donation.status).toBe("refund_pending");

    svc.ledger.down = false;
    await svc.later();
    expect((await svc.see(id, donor)).status).toBe("refunded");
    expect([paypal.moved.refunds, svc.ledger.holds.size]).toEqual([1, 1]);
  });

  it("PayPal refuses: the gift is as it was, and the ledger is told to free the money", async () => {
    const id = await paid();
    paypal.faults.push({ match: /refund$/, when: "before", how: "refuse", times: 1 });
    expect((await order(id)).body.status).toBe("succeeded");
    expect(await kinds(id)).toEqual(["donation.succeeded", "donation.refund_failed"]);
    const [, failed] = await svc.eventsOf(id);
    const [first] = [...svc.ledger.holds.keys()];
    expect(failed?.payload).toMatchObject({ refund_id: first, amount: { amount: 1200n } });
    // Another try is another refund, with a hold of its own.
    expect((await order(id)).body.status).toBe("refunded");
    expect(svc.ledger.holds.size).toBe(2);
  });

  it("a refusal by the ledger is not announced: nothing was held", async () => {
    const id = await paid();
    svc.ledger.places.set(id, "pending");
    expect((await order(id)).status).toBe(409);
    expect(await kinds(id)).toEqual(["donation.succeeded"]);
  });

  it("a dispute that comes while it is on its way back takes nothing twice", async () => {
    const id = await paid();
    paypal.faults.push({ match: /refund$/, when: "before", how: "hang", times: 1 });
    expect((await order(id)).body.status).toBe("refund_pending");
    await svc.deliver(paypal.dispute(id).webhook());
    expect((await svc.see(id, donor)).status).toBe("disputed");
    await svc.later();
    expect(paypal.moved.refunds).toBe(1);
    expect(await kinds(id)).toEqual(["donation.succeeded", "donation.refunded"]);
  });
});

it("asks the ledger over HTTP, and tells a no from no answer", async () => {
  let answer: { status: number; body: object } = { status: 201, body: {} };
  const seen: { url: string | undefined; auth: string | undefined; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      seen.push({ url: request.url, auth: request.headers.authorization, body });
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    });
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const ledger = httpLedger({ baseUrl, token: () => Promise.resolve("t1") });
  const [refundId, donationId] = [uuidV7(), uuidV7()];
  const hold = () =>
    ledger.holdRefund({ refundId, donationId, amount: money(5n, "JPY"), coverage: null });
  try {
    await hold();
    expect(seen[0]).toMatchObject({ url: "/refund-holds", auth: "Bearer t1" });
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      refund_id: refundId,
      donation_id: donationId,
      amount: { amount_minor: "5", currency: "JPY" },
      coverage_source: null,
    });
    answer = { status: 409, body: { code: "gift_disbursed" } };
    await expect(hold()).rejects.toThrow(LedgerRefusal);
    // It may not have booked the gift yet, so this is no final answer.
    answer = { status: 404, body: { code: "gift_not_found" } };
    await expect(hold()).rejects.toThrow(LedgerUnclear);
    expect(await ledger.disbursementOf(donationId)).toBeNull();
    answer = { status: 500, body: { code: "internal_error" } };
    await expect(hold()).rejects.toThrow(LedgerUnclear);
    await expect(ledger.disbursementOf(donationId)).rejects.toThrow(LedgerUnclear);
    answer = { status: 200, body: { disbursement: "pending" } };
    expect(await ledger.disbursementOf(donationId)).toBe("pending");
  } finally {
    server.close();
  }
  await expect(hold()).rejects.toThrow(LedgerUnclear);
});

it("the window is two days unless it is set", () => {
  expect(refundWindowFrom({})).toBe(48);
  expect(refundWindowFrom({ REFUND_WINDOW_HOURS: "0" })).toBe(0);
  expect(() => refundWindowFrom({ REFUND_WINDOW_HOURS: "two days" })).toThrow(/whole number/);
});
