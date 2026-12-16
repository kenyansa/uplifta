import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { advance } from "../src/donations.ts";
import { runDue } from "../src/jobs.ts";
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
      timeoutMs: 400,
    }),
  });
});
afterAll(async () => {
  await svc.close();
  paypal.close();
});

let donors = 0;
/** A donor whose first monthly gift is paid. */
async function subscribe(startedDaysAgo = 0) {
  const donor = { id: `monthly-${String(++donors)}`, roles: ["donor"] };
  const { body } = await svc.give(donor, { schedule: "monthly" });
  paypal.enterCard(body.donation_id);
  await svc.confirm(body.donation_id, donor);
  await svc.deliver(paypal.captureWebhook(body.donation_id));
  const giftId = (await svc.see(body.donation_id, donor)).monthly_gift_id ?? "";
  if (startedDaysAgo > 0) {
    await svc.pool.query(
      `UPDATE monthly_gifts SET started_on = current_date - $2::int WHERE id = $1`,
      [giftId, startedDaysAgo],
    );
  }
  return { donor, first: body.donation_id, giftId };
}
/** A month has passed, so its day has come. Between tries of one month, just the days do. */
const due = async (giftId: string) => {
  const { rows } = await svc.pool.query<{ attempt: number }>(
    "SELECT attempt FROM monthly_gifts WHERE id = $1",
    [giftId],
  );
  if (rows[0]?.attempt === 1) {
    await svc.pool.query(
      `UPDATE donations SET period = (period - interval '1 month')::date WHERE monthly_gift_id = $1`,
      [giftId],
    );
    await svc.pool.query(
      `UPDATE monthly_gifts SET started_on = (started_on - interval '1 month')::date,
         period = current_date WHERE id = $1`,
      [giftId],
    );
  }
  await svc.pool.query("UPDATE monthly_gifts SET charge_on = current_date WHERE id = $1", [giftId]);
};
const gift = async (giftId: string) => {
  const { rows } = await svc.pool.query<{
    status: string;
    attempt: number;
    days: number | null;
    next: string | null;
    card_token: string | null;
  }>(
    `SELECT status, attempt, charge_on - current_date AS days, charge_on::text AS next, card_token
     FROM monthly_gifts WHERE id = $1`,
    [giftId],
  );
  return rows[0];
};
const charges = async (giftId: string) => {
  const { rows } = await svc.pool.query<{ id: string; status: string }>(
    "SELECT id, status FROM donations WHERE monthly_gift_id = $1 ORDER BY created_at, id",
    [giftId],
  );
  return rows;
};
/** The saved card stops working. */
const breakCard = async (giftId: string) => {
  paypal.tokens.set((await gift(giftId))?.card_token ?? "", { name: "CCREJECT-REFUSED" });
};

describe("a monthly gift", () => {
  it("starts with the first payment, and shows the donor when the next is", async () => {
    const { donor, giftId } = await subscribe();
    const list = (await svc.call(donor, "GET", "/monthly-gifts")).body as unknown as {
      monthly_gifts: object[];
    };
    const { rows } = await svc.pool.query<{ next: string }>(
      "SELECT (current_date + interval '1 month')::date::text AS next",
    );
    expect(list.monthly_gifts).toMatchObject([
      {
        monthly_gift_id: giftId,
        status: "active",
        card: { brand: "VISA", last4: "0004" },
        next_charge_on: rows[0]?.next,
      },
    ]);
    expect(JSON.stringify(list)).not.toContain((await gift(giftId))?.card_token);
  });

  it("needs an account, so that it can be stopped", async () => {
    const answer = await svc.give("guest", { schedule: "monthly" });
    expect([answer.status, answer.body.code]).toEqual([403, "sign_in_required"]);
  });

  it("charges the saved card when due: once, and announces each payment", async () => {
    const { donor, giftId, first } = await subscribe();
    await due(giftId);
    const before = paypal.moved.captures;
    // Several instances, all looking at the same time.
    await Promise.all([1, 2, 3, 4].map(() => runDue(svc.engine)));
    await svc.later();
    expect(paypal.moved.captures - before).toBe(1);
    const [, second, ...more] = await charges(giftId);
    expect(second?.status).toBe("succeeded");
    expect(more).toEqual([]);
    const receipts = await Promise.all(
      [first, second?.id ?? ""].map(async (id) => (await svc.see(id, donor)).receipt_number),
    );
    expect(new Set(receipts).size).toBe(2);
    expect((await svc.eventsOf(second?.id ?? "")).map((event) => event.type)).toEqual([
      "donation.succeeded",
    ]);
    expect((await gift(giftId))?.days).toBeGreaterThan(26);
  });

  it("no answer while charging: never charged twice", async () => {
    const { giftId } = await subscribe();
    await due(giftId);
    const before = paypal.moved.captures;
    paypal.faults.push({ match: /capture$/, when: "after", how: "hang", times: 1 });
    await runDue(svc.engine);
    expect((await charges(giftId))[1]?.status).toBe("processing");
    await svc.later();
    expect((await charges(giftId))[1]?.status).toBe("succeeded");
    expect(paypal.moved.captures - before).toBe(1);
  });

  it("a card that fails is tried three times, three days apart, then the gift lapses", async () => {
    const { giftId } = await subscribe();
    await breakCard(giftId);
    await due(giftId);
    for (const expected of [
      { status: "active", attempt: 2, days: 3 },
      { status: "active", attempt: 3, days: 3 },
      { status: "lapsed", days: null },
    ]) {
      await runDue(svc.engine);
      await svc.later();
      expect(await gift(giftId)).toMatchObject(expected);
      if (expected.status === "active") await due(giftId);
    }
    expect((await charges(giftId)).map(({ status }) => status)).toEqual([
      "succeeded",
      "failed",
      "failed",
      "failed",
    ]);
    // The card is not kept.
    await runDue(svc.engine);
    expect((await gift(giftId))?.card_token).toBeNull();
  });

  it("stopped by its donor, and only by them: not charged again, and the card is forgotten", async () => {
    const { donor, giftId } = await subscribe();
    const token = (await gift(giftId))?.card_token ?? "";
    const path = `/monthly-gifts/${giftId}/cancel`;
    expect((await svc.call({ id: "x", roles: ["donor"] }, "POST", path)).status).toBe(404);
    await due(giftId);
    expect((await svc.call(donor, "POST", path)).body.status).toBe("canceled");
    expect((await svc.call(donor, "POST", path)).body.status).toBe("canceled");
    await runDue(svc.engine);
    expect(await charges(giftId)).toHaveLength(1);
    expect(paypal.tokens.has(token)).toBe(false);
  });

  it("stopped after its charge was prepared but before it was sent: not charged", async () => {
    const { donor, giftId } = await subscribe();
    await due(giftId);
    const before = paypal.moved.captures;
    const id = (await nextDueDonation(svc.pool)) ?? "";
    await svc.call(donor, "POST", `/monthly-gifts/${giftId}/cancel`);
    await advance(svc.engine, id);
    expect((await svc.see(id, donor)).status).toBe("canceled");
    expect(paypal.moved.captures).toBe(before);
  });

  it("months nobody was there to charge are skipped, not charged all at once", async () => {
    const { giftId } = await subscribe(200);
    await svc.pool.query(
      `UPDATE monthly_gifts SET charge_on = current_date - 100, period = current_date - 100
       WHERE id = $1`,
      [giftId],
    );
    for (let n = 0; n < 3; n++) {
      await runDue(svc.engine);
      await svc.later();
    }
    expect(await charges(giftId)).toHaveLength(2);
    expect((await gift(giftId))?.days).toBeGreaterThan(0);
  });

  it("whose month is already paid is passed over, and does not hold up the others", async () => {
    const [stuck, next] = [await subscribe(), await subscribe()];
    await due(next.giftId);
    await svc.pool.query(
      "UPDATE monthly_gifts SET charge_on = current_date - 1, period = current_date WHERE id = $1",
      [stuck.giftId],
    );
    await runDue(svc.engine);
    await svc.later();
    expect(await charges(stuck.giftId)).toHaveLength(1);
    expect((await gift(stuck.giftId))?.days).toBeGreaterThan(26);
    expect(await charges(next.giftId)).toHaveLength(2);
  });

  it("the database itself refuses a second payment for one month", async () => {
    const { giftId, first } = await subscribe();
    await expect(
      svc.pool.query(
        `INSERT INTO donations (id, donor_id, amount, currency, schedule, restriction, gateway,
                                monthly_gift_id, period)
         SELECT gen_random_uuid(), donor_id, amount, currency, schedule, restriction, gateway,
                $2, period FROM donations WHERE id = $1`,
        [first, giftId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

it("started on the 31st, is due on the last day of shorter months", async () => {
  const { rows } = await svc.pool.query<{ due: string }>(
    `SELECT (date '2026-01-31' + make_interval(months => n))::date::text AS due
     FROM generate_series(1, 3) AS n`,
  );
  expect(rows.map((row) => row.due)).toEqual(["2026-02-28", "2026-03-31", "2026-04-30"]);
});
