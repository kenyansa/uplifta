// A gift in KES against Safaricom's real sandbox. Its test number never pays:
// every prompt ends as "cancelled by user" or "cannot be reached". So this
// proves the request, the status query and a clean end, but no success
// (docs/sandboxes.md).
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { TEST_PHONE } from "../../src/daraja.ts";
import { darajaFrom } from "../../src/server.ts";
import { startDonations, type TestDonations } from "../helpers.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));

let svc: TestDonations;
beforeAll(async () => {
  // No address for callbacks: none can come, as when they are lost.
  svc = await startDonations(inject("pgUrl"), {
    daraja: darajaFrom({ ...env, PUBLIC_CALLBACK_BASE_URL: "" }),
  });
});
afterAll(() => svc.close());

it("prompts the test phone once, and finds out without a callback how it ended", async () => {
  const { body } = await svc.give("guest", { amount: { amount_minor: "2000", currency: "KES" } });
  const confirmed = await svc.call("guest", "POST", `/donations/${body.donation_id}/confirm`, {
    phone: TEST_PHONE,
  });
  expect(confirmed.body).toMatchObject({ status: "processing" });

  let after = await svc.see(body.donation_id);
  for (let n = 0; n < 12 && after.status === "processing"; n++) {
    await sleep(10_000);
    await svc.later();
    after = await svc.see(body.donation_id);
  }
  expect(after.status, svc.lines.slice(-5).join("")).toBe("failed");
  expect(["canceled_by_donor", "phone_unreachable"]).toContain(after.failure_code);
  const events = await svc.eventsOf(body.donation_id);
  expect(events.map(({ type }) => type)).toEqual(["donation.payment_declined"]);
});
