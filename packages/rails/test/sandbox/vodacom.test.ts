// M-Pesa payouts in Tanzania through Vodacom's real sandbox, to its test number.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { money } from "@uplifta/money";
import { expect, it } from "vitest";
import { RailUnclear, vodacomSandbox } from "../../src/index.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
const need = (name: string) => {
  const value = env[name] ?? "";
  if (value === "") throw new Error(`Missing ${name} (docs/sandboxes.md)`);
  return value;
};
const rail = vodacomSandbox({
  apiKey: need("VODACOM_MPESA_API_KEY"),
  publicKey: need("VODACOM_MPESA_PUBLIC_KEY"),
});
const order = () => ({
  reference: randomUUID(),
  amount: money(2_500_000n, "TZS"),
  to: { phone: "+255712345678" },
});

it("pays while we wait, and once, however often it is sent", async () => {
  const mine = order();
  const paid = await rail.submit(mine);
  expect(paid.state).toBe("paid");
  expect("railId" in paid && paid.railId).toMatch(/^\w{8,}$/);
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
});

it("cannot say how a payment went, so a person decides (§8.3)", async () => {
  const mine = order();
  await rail.submit(mine);
  await expect(
    rail.queryStatus({ reference: mine.reference, sentAt: new Date(Date.now() - 600_000) }),
  ).rejects.toThrow(RailUnclear);
});
