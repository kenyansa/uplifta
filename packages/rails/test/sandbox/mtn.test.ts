// MTN payouts through MTN's real sandbox, to its test numbers.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { money } from "@uplifta/money";
import { expect, it } from "vitest";
import { mtnSandbox } from "../../src/index.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
const need = (name: string) => {
  const value = env[name] ?? "";
  if (value === "") throw new Error(`Missing ${name} (docs/sandboxes.md)`);
  return value;
};
const rail = mtnSandbox({
  subscriptionKey: need("MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY"),
  apiUser: need("MTN_MOMO_API_USER"),
  apiKey: need("MTN_MOMO_API_KEY"),
});

const order = (phone: string) => ({
  reference: randomUUID(),
  amount: money(150_000n, "UGX"),
  to: { phone },
});
const ask = (reference: string) =>
  rail.queryStatus({ reference, sentAt: new Date(Date.now() - 600_000) });
async function ends(reference: string) {
  for (let waited = 0; ; waited += 2) {
    const said = await ask(reference);
    if (said.state !== "pending" || waited >= 30) return said;
    await sleep(2000);
  }
}

it("pays once, however often it is sent, and says the same when asked", async () => {
  const mine = order("+256712345678");
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  const paid = await ends(mine.reference);
  expect(paid).toMatchObject({ state: "paid", amount: mine.amount });
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  expect(await ask(mine.reference)).toEqual(paid);
});

it.each([
  ["450", "refused"],
  ["451", "cancelled"],
  ["452", "expired"],
  ["455", "insufficient_float"],
  ["456", "limit_reached"],
  ["457", "account_not_found"],
  ["458", "not_permitted"],
  ["459", "not_permitted"],
  ["460", "not_permitted"],
  ["461", "not_permitted"],
  ["462", "refused"],
  ["463", "refused"],
])("the number ending in %s fails: %s", async (ending, code) => {
  const mine = order(`+256770123${ending}`);
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  expect(await ends(mine.reference)).toEqual({ state: "failed", code });
});

it("one that stays under way is neither paid nor failed", async () => {
  const mine = order("+256770123453");
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  expect(await ends(mine.reference)).toEqual({ state: "pending" });
});

it("says that it never heard of a payment", async () => {
  expect(await ask(randomUUID())).toEqual({ state: "failed", code: "not_received" });
});

it("knows whose number it is, and which is nobody's", async () => {
  const name = async (phone: string) => {
    if (rail.lookupAccountName === undefined) throw new Error("it has no lookup");
    return rail.lookupAccountName({ phone });
  };
  expect(await name("+256712345678")).toBe("Sand Box");
  expect(await name("+256770123450")).toBeUndefined();
});
