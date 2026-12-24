import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { GIFTS, seedGifts } from "../seed/gifts.ts";
import { startDonations, type TestDonations } from "./helpers.ts";

const PROGRAMMES = { KE: uuidV7(), MW: uuidV7() };
let service: TestDonations;
beforeAll(async () => {
  service = await startDonations(inject("pgUrl"), {});
});
afterAll(() => service.close());

it("gives each demo gift once, in every currency, as the service itself would", async () => {
  // Cut short in the middle: a large part is there, and one gift is half made.
  let asked = 0;
  service.risk.decide = () => {
    if (++asked === 8) throw new Error("cut short");
    return "allow";
  };
  await expect(seedGifts(service.engine, PROGRAMMES)).rejects.toThrow("cut short");
  service.risk.decide = () => "allow";
  const before = await service.pool.query("SELECT FROM donations WHERE status = 'succeeded'");
  expect(await seedGifts(service.engine, PROGRAMMES)).toBe(GIFTS.length - (before.rowCount ?? 0));
  expect(await seedGifts(service.engine, PROGRAMMES)).toBe(0);

  const { rows } = await service.pool.query<{ id: string; status: string; currency: string }>(
    "SELECT id, status, currency FROM donations",
  );
  expect(rows).toHaveLength(GIFTS.length);
  expect(new Set(rows.map(({ status }) => status))).toEqual(new Set(["succeeded"]));
  expect(new Set(rows.map(({ currency }) => currency)).size).toBe(8);
  for (const { id } of rows) {
    const events = await service.eventsOf(id);
    expect(events.map(({ type }) => type)).toEqual(["donation.succeeded"]);
  }
  // Nothing is left for the jobs, which would ask PayPal about gifts it never saw.
  const open = await service.pool.query("SELECT FROM donations WHERE check_after IS NOT NULL");
  expect(open.rowCount).toBe(0);
});

it("leaves no pounds waiting for finance, so that the demo's £50 are the first", () => {
  const waiting = GIFTS.filter(({ country }) => country === null);
  expect(waiting.length).toBeGreaterThan(0);
  expect(waiting.map(({ amount }) => amount.currency)).not.toContain("GBP");
});
