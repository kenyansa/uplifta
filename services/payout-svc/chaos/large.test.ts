// One batch of 100,000 payments (§8.1, EGR-7): all paid once, and no rail used
// faster than it allows. It takes hours on a laptop. CHAOS_TRANSFERS makes it smaller.
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { DEFAULTS } from "../../rail-simulator/src/settings.ts";
import {
  ALL_WELL,
  BOOKS_RIGHT,
  auditTrail,
  checkBooks,
  checkPayments,
  overrun,
  strangers,
} from "./checks.ts";
import { railsOf, startPlatform, until, type Platform } from "./platform.ts";

const HOUR = 3_600_000;
const given = process.env["CHAOS_TRANSFERS"]?.trim() ?? "";
const TRANSFERS = given === "" ? 100_000 : Number(given);
if (!Number.isInteger(TRANSFERS) || TRANSFERS < 1) {
  throw new Error("CHAOS_TRANSFERS must be a whole number of payments");
}

let platform: Platform;
beforeAll(async () => {
  platform = await startPlatform({ pgUrl: inject("pgUrl"), redisUrl: inject("redisUrl") });
  await platform.fillFloats();
  // Only what ends well by itself: here every last payment has to arrive.
  await platform.misbehave(railsOf("KE"), {
    ...DEFAULTS,
    lost_callbacks: 1,
    duplicate_callbacks: 5,
    early_callbacks: 5,
  });
});
afterAll(async () => {
  await platform.close();
});

const started = Date.now();
const say = (what: string) => {
  const minutes = ((Date.now() - started) / 60_000).toFixed(1);
  process.stdout.write(`${minutes.padStart(6)} min  ${what}\n`);
};

it(
  `pays ${String(TRANSFERS)} people once each, within the rails' limits`,
  async () => {
    const programme = await platform.programme("One large batch", "KE", TRANSFERS);
    say(`${String(TRANSFERS)} people are enrolled`);
    const batchId = await platform.pay(programme, HOUR);
    say("the batch is approved");

    const sending = Date.now();
    const perSecond = (n: number) => (n / ((Date.now() - sending) / 1000)).toFixed(1);
    let saidAt = Date.now();
    let arrived = false;
    await until(
      "the batch to be completed",
      async () => {
        const progress = await platform.progress(batchId);
        const { booked = 0, confirmed = 0 } = progress;
        if (!arrived && booked + confirmed === TRANSFERS) {
          arrived = true;
          say(`everybody has their money: ${perSecond(TRANSFERS)} a second`);
        }
        if (Date.now() - saidAt > 60_000) {
          saidAt = Date.now();
          say(JSON.stringify(progress));
        }
        // From the database: over hours, one slow answer must not end the run.
        const { rows } = await platform.db["payout-svc"].query<{ status: string }>(
          "SELECT status FROM payout_batches WHERE id = $1",
          [batchId],
        );
        return rows[0]?.status === "completed";
      },
      { withinMs: 23 * HOUR, everyMs: 5000 },
    );
    say(`the batch is completed and booked: ${perSecond(TRANSFERS)} a second`);

    const { people, ...found } = await checkPayments(platform, programme, batchId);
    expect(people).toBe(TRANSFERS);
    expect(found).toEqual(ALL_WELL);
    expect(await platform.progress(batchId)).toEqual({ booked: TRANSFERS });
    expect(await strangers(platform)).toEqual([]);
    expect(await overrun(platform)).toEqual([]);
    expect(await checkBooks(platform)).toEqual(BOOKS_RIGHT);
    expect(platform.exits()).toEqual([]);
  },
  24 * HOUR,
);

it(
  "the audit chain is whole, and holds every event once",
  async () => {
    for (const { name, wrote, inTheChain } of await auditTrail(platform, 23 * HOUR)) {
      say(`${name} wrote ${String(wrote)} audit events`);
      expect(inTheChain, name).toBe(wrote);
    }
    const verified = await platform.ask("auditor", "audit-svc", "GET", "/audit/verify");
    expect(verified).toMatchObject({ status: "intact" });
    say("the audit chain is verified");
  },
  24 * HOUR,
);
