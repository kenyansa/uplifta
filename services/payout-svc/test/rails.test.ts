import { RAILS } from "@uplifta/contracts";
import { expect, it } from "vitest";
import { railsFrom } from "../src/rails.ts";

const env = { RAIL_SIMULATOR_SECRET: "a secret for tests that is long enough" };
const daraja = {
  ...env,
  PAYOUT_SANDBOXES: "mpesa-ke",
  DARAJA_CONSUMER_KEY: "key",
  DARAJA_CONSUMER_SECRET: "secret",
  DARAJA_INITIATOR_NAME: "testapi",
  DARAJA_INITIATOR_PASSWORD: "password",
  PUBLIC_CALLBACK_BASE_URL: "https://uplifta.example",
};
/** Its sandbox is asked more gently than the simulator. */
const pace = (rails: ReturnType<typeof railsFrom>) => rails.get("mpesa-ke")?.limits().perSecond;

it("every rail is simulated, unless told otherwise", () => {
  const rails = railsFrom({ ...daraja, PAYOUT_SANDBOXES: "" });
  expect([...rails.keys()].sort()).toEqual(Object.keys(RAILS).sort());
  expect(pace(rails)).toBe(50);
});

it("connects the rails it names, and no other", () => {
  const rails = railsFrom(daraja);
  expect(rails.size).toBe(Object.keys(RAILS).length);
  expect([pace(rails), rails.get("airtel-ke")?.limits().perSecond]).toEqual([2, 50]);
});

it("says what is missing or wrong before anything starts", () => {
  expect(() => railsFrom({ ...daraja, PUBLIC_CALLBACK_BASE_URL: "" })).toThrow(
    "Missing PUBLIC_CALLBACK_BASE_URL",
  );
  expect(() => railsFrom({ ...daraja, DARAJA_INITIATOR_PASSWORD: " " })).toThrow(
    "Missing DARAJA_INITIATOR_PASSWORD",
  );
  expect(() => railsFrom({ ...daraja, PAYOUT_SANDBOXES: "mpesa-ke,bank-ke" })).toThrow(
    "bank-ke has no sandbox",
  );
  expect(() => railsFrom({})).toThrow("Missing RAIL_SIMULATOR_SECRET");
});
