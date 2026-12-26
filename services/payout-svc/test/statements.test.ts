// A sandbox rail's statement, built from what it told us (D39).
import { describe, expect, it } from "vitest";
import { hearFromRail } from "../src/transfers.ts";
import {
  AMOUNT,
  app,
  auth,
  funded,
  logger,
  mpesa,
  pool,
  rails,
  round,
  settles,
  startCopy,
} from "./harness.ts";

type Caller = Parameters<typeof auth.serviceToken>[0];
const statementOf = async (day: string, caller: Caller = "recon-svc") =>
  app.inject({
    url: `/statements/mpesa-ke/${day}`,
    headers: { authorization: `Bearer ${await auth.serviceToken(caller, "payout-svc")}` },
  });
// The day by the rail's clocks (Nairobi, UTC+3).
const dayAt = (time: number) => new Date(time + 3 * 3_600_000).toISOString().slice(0, 10);
const today = () => dayAt(Date.now());

describe("a rail's statement", () => {
  it("has each payment it said it paid, once, without a name", async () => {
    rails.set("mpesa-ke", mpesa.adapter);
    const before = Date.now();
    const said = mpesa.answer;
    mpesa.answer = async (order) => ({ ...(await said(order)), accountName: "Amina Test" });
    try {
      await funded(3);
      await round(await startCopy());
      await settles({ confirmed: 3 });
    } finally {
      mpesa.answer = said;
    }
    const { rows } = await pool.query<{ reference: string; rail_id: string }>(
      "SELECT reference, rail_id FROM transfer_attempts ORDER BY reference",
    );
    // Told again, as rails do.
    const [first] = rows;
    if (first === undefined) throw new Error("no attempts");
    const again = { state: "paid" as const, railId: first.rail_id, amount: AMOUNT };
    await hearFromRail(pool, logger, { rail: "mpesa-ke", reference: first.reference }, again);

    const lines: ReturnType<typeof mpesa.adapter.parseStatement> = [];
    // Two days, if midnight in Nairobi has just gone by.
    for (const day of new Set([dayAt(before), today()])) {
      const response = await statementOf(day);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/csv");
      expect(response.body).not.toContain("Amina");
      lines.push(...mpesa.adapter.parseStatement(response.body));
    }
    expect(
      lines.map(({ reference, railId, amount }) => ({ reference, rail_id: railId, amount })),
    ).toEqual(expect.arrayContaining(rows.map((row) => ({ ...row, amount: AMOUNT }))));
    expect(lines).toHaveLength(3);
  });

  it("of another day is empty, and is for reconciliation only", async () => {
    rails.set("mpesa-ke", mpesa.adapter);
    await funded(1);
    await round(await startCopy());
    await settles({ confirmed: 1 });
    // Not yesterday: midnight in Nairobi may have gone by since it was paid.
    const earlier = dayAt(Date.now() - 48 * 3_600_000);
    expect(mpesa.adapter.parseStatement((await statementOf(earlier)).body)).toEqual([]);
    expect((await statementOf(today(), "ledger-svc")).statusCode).toBe(403);
    expect((await statementOf("15-01-2027")).statusCode).toBe(400);
  });
});
