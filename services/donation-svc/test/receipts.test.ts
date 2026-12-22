// Where receipts go, and who may learn it (ADR-0008).
import { whoMayCall } from "@uplifta/auth/testing";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { nextDueDonation } from "../src/monthly.ts";
import { payPal } from "../src/paypal.ts";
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
    }),
  });
});
afterAll(async () => {
  await svc.close();
  paypal.close();
});

const EMAIL = "Ana.Donor@example.org";
const receipt = async (id: string) => {
  const token = await svc.auth.serviceToken("notify-svc", "donation-svc");
  const response = await svc.app.inject({
    url: `/donations/${id}/receipt`,
    headers: { authorization: `Bearer ${token}` },
  });
  return response.json<{ email: string | null; donation: { donation_id: string } }>();
};

it("gives notify-svc the address, and nobody else", async () => {
  const { body } = await svc.give("guest", { receipt_email: EMAIL });
  expect(await receipt(body.donation_id)).toMatchObject({
    email: EMAIL,
    donation: { donation_id: body.donation_id },
  });
  const allowed = await whoMayCall(svc.auth, "donation-svc", async (headers) => {
    const url = `/donations/${body.donation_id}/receipt`;
    return (await svc.app.inject({ url, headers })).statusCode;
  });
  expect(allowed).toEqual({ users: [], services: ["notify-svc"], anonymous: false });
});

it("has no address if the donor gave none", async () => {
  const { body } = await svc.give("guest");
  expect((await receipt(body.donation_id)).email).toBeNull();
});

it("does not take another address under the same key", async () => {
  const key = "receipt-key-0000001";
  expect((await svc.give("guest", { receipt_email: EMAIL }, key)).status).toBe(201);
  expect((await svc.give("guest", { receipt_email: EMAIL }, key)).status).toBe(201);
  expect((await svc.give("guest", { receipt_email: "eve@example.org" }, key)).status).toBe(422);
});

it("sends each month's receipt to where the first one went", async () => {
  const donor = { id: "monthly-receipts", roles: ["donor"] };
  const { body } = await svc.give(donor, { schedule: "monthly", receipt_email: EMAIL });
  paypal.enterCard(body.donation_id);
  await svc.confirm(body.donation_id, donor);
  await svc.deliver(paypal.captureWebhook(body.donation_id));
  await svc.pool.query(
    "UPDATE monthly_gifts SET charge_on = current_date, period = current_date + 1",
  );
  const next = await nextDueDonation(svc.pool);
  expect(next).toBeDefined();
  expect((await receipt(next ?? "")).email).toBe(EMAIL);
});

it("keeps the address unreadable, and out of events, logs and answers", async () => {
  const { body } = await svc.give("guest", { receipt_email: EMAIL });
  paypal.enterCard(body.donation_id);
  await svc.confirm(body.donation_id);
  await svc.deliver(paypal.captureWebhook(body.donation_id));
  expect((await svc.see(body.donation_id)).status).toBe("succeeded");
  const stored: string[] = [JSON.stringify(await svc.see(body.donation_id)), ...svc.lines];
  for (const table of ["donations", "monthly_gifts", "donors", "outbox"]) {
    const { rows } = await svc.pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
    stored.push(...rows.map(({ row }) => row));
  }
  expect(stored.join("\n").toLowerCase()).not.toContain(EMAIL.toLowerCase());
});

it("tells the website what may be given, and how", async () => {
  const { body } = await svc.call("guest", "GET", "/giving-options");
  expect(body).toMatchObject({ paypal_client_id: "client-id" });
  expect(body).toHaveProperty(
    "currencies",
    expect.arrayContaining([
      {
        currency: "KES",
        min_minor: "1000",
        max_minor: "25000000",
        name_from_minor: "13000000",
        method: "mpesa",
        monthly: false,
      },
      {
        currency: "JPY",
        min_minor: "100",
        max_minor: "1500000",
        name_from_minor: "150000",
        method: "card",
        monthly: true,
      },
    ]),
  );
});

it("tells insights-svc, and nobody else, our id for whoever signed in (ADR-0014)", async () => {
  const donor = { id: "insights-donor", roles: ["donor"] };
  const { body } = await svc.give(donor);
  const ask = async (subject: string) => {
    const token = await svc.auth.serviceToken("insights-svc", "donation-svc");
    const response = await svc.app.inject({
      url: `/donors/${subject}`,
      headers: { authorization: `Bearer ${token}` },
    });
    return response.json<{ donor_id: string | null }>();
  };
  const { rows } = await svc.pool.query<{ donor_id: string }>(
    "SELECT donor_id FROM donations WHERE id = $1",
    [body.donation_id],
  );
  expect(await ask("insights-donor")).toEqual({ donor_id: rows[0]?.donor_id });
  expect(await ask("never-gave")).toEqual({ donor_id: null });
  const allowed = await whoMayCall(svc.auth, "donation-svc", async (headers) => {
    return (await svc.app.inject({ url: "/donors/insights-donor", headers })).statusCode;
  });
  expect(allowed).toEqual({ users: [], services: ["insights-svc"], anonymous: false });
});
