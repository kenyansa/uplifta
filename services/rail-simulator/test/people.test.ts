// The mock ID registers, and the names behind numbers.
import { whoMayCall } from "@uplifta/auth/testing";
import { simulatedRail } from "@uplifta/rails";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SECRET, startSimulator } from "./helpers.ts";

let world: Awaited<ReturnType<typeof startSimulator>>;
beforeAll(async () => {
  world = await startSimulator();
});
afterAll(() => world.stop());

const post = async (url: string, payload: object) => {
  const token = await world.auth.serviceToken("registry-svc", "rail-simulator");
  const headers = { authorization: `Bearer ${token}` };
  return world.app.inject({ method: "POST", url, headers, payload });
};
const ADA = {
  country: "KE",
  national_id: "990 000 777",
  full_name: "Achieng Quillfeather Owuor",
  date_of_birth: "1987-06-05",
};

it("knows people by country and ID number, and forgets who they were before", async () => {
  expect((await post("/people", { ...ADA, full_name: "Somebody Else" })).statusCode).toBe(200);
  expect((await post("/people", ADA)).statusCode).toBe(200);
  const ask = async (country: string, national_id: string) =>
    (await post(`/id-registries/${country}/lookups`, { national_id })).json<object>();
  expect(await ask("KE", "990000777")).toEqual({
    person: { full_name: ADA.full_name, date_of_birth: ADA.date_of_birth },
  });
  expect(await ask("KE", "990000778")).toEqual({ person: null });
  expect(await ask("UG", "990000777")).toEqual({ person: null });
});

it("gives a person's name for their numbers, however a provider writes them", async () => {
  const numbers = [{ number: "0199 000 777" }, { number: "+256770000777", name: "Her Son" }];
  await post("/people", { ...ADA, numbers: [...numbers, { number: "BANK01 0100777" }] });
  const nameOn = (rail: "airtel-ke" | "mtn-ug" | "bank-ke", to: object) =>
    simulatedRail(rail, {
      baseUrl: world.baseUrl,
      secret: SECRET,
      callbackBaseUrl: world.callbackBaseUrl,
    }).lookupAccountName?.(to as { phone: string });
  expect(await nameOn("airtel-ke", { phone: "+254199000777" })).toBe(ADA.full_name);
  expect(await nameOn("mtn-ug", { phone: "+256770000777" })).toBe("Her Son");
  expect(await nameOn("bank-ke", { account: "0100777", bankCode: "BANK01" })).toBe(ADA.full_name);
  expect(world.lines.join("")).not.toMatch(/199000777|Quillfeather/);
});

it("is asked by the registry alone", async () => {
  const ask = (url: string) =>
    whoMayCall(
      world.auth,
      "rail-simulator",
      async (headers) =>
        (await world.app.inject({ method: "POST", url, headers, payload: {} })).statusCode,
    );
  const services = ["registry-svc"];
  expect(await ask("/id-registries/KE/lookups")).toEqual({ users: [], services, anonymous: false });
  expect(await ask("/people")).toEqual({ users: ["admin"], services, anonymous: false });
});
