// A real message through Africa's Talking's sandbox. It shows up in its
// simulator, if SMS_SANDBOX_PHONE is open there.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { uuidV7 } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import { expect, it } from "vitest";
import { SANDBOX_PHONE, africasTalking } from "../../src/africas-talking.ts";
import { SmsRefused } from "../../src/sms.ts";
import { paidSms } from "../../src/sms-templates.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
const username = env["AFRICASTALKING_USERNAME"] ?? "";
const apiKey = env["AFRICASTALKING_API_KEY"] ?? "";
const phone = (env["SMS_SANDBOX_PHONE"] ?? "") || SANDBOX_PHONE;

it.each(["sw", "en"])("takes our message: %s", async (language) => {
  const text = paidSms(language, {
    amount: money(300_000n, "KES"),
    transferId: uuidV7(),
    helpNumber: "0800 000 000",
  });
  expect(await africasTalking({ username, apiKey, phone })(phone, text, "")).toMatch(/^ATXid_/);
});

it("refuses a number that cannot be", async () => {
  const send = africasTalking({ username, apiKey, phone: "+254199000001" });
  await expect(send("", "Habari", "")).rejects.toBeInstanceOf(SmsRefused);
});

it("refuses a wrong key, which may be put right later", async () => {
  const send = africasTalking({ username, apiKey: "wrong", phone });
  await expect(send("", "Habari", "")).rejects.toThrow("HTTP 401");
});
