import { describe, expect, it } from "vitest";
import {
  ROLES,
  inScope,
  mayCall,
  type Principal,
  type Role,
  type UserPrincipal,
} from "../src/index.ts";

const user = (
  roles: Role[],
  countries: string[] = [],
  programmes: string[] = [],
): UserPrincipal => ({ type: "user", id: "u", roles, countries, programmes });
const payout: Principal = { type: "service", id: "payout-svc" };

describe("mayCall", () => {
  it("lets in the named roles and services, and nobody else", () => {
    const access = { users: ["finance_maker"], services: ["payout-svc"] } as const;
    expect(ROLES.filter((role) => mayCall(user([role]), access))).toEqual(["finance_maker"]);
    expect(mayCall(user(["donor", "finance_maker"]), access)).toBe(true);
    expect(mayCall(user([]), access)).toBe(false);
    expect(mayCall(payout, access)).toBe(true);
    expect(mayCall({ type: "service", id: "recon-svc" }, access)).toBe(false);
  });

  it("an admin gets in nowhere by being an admin (separation of duties)", () => {
    expect(mayCall(user(["admin"]), { users: ["finance_approver"] })).toBe(false);
  });

  it("a rule that names nobody lets nobody in", () => {
    expect(mayCall(user([...ROLES]), {})).toBe(false);
    expect(mayCall(payout, {})).toBe(false);
  });

  it("naming roles does not let services in, nor the reverse", () => {
    expect(mayCall(payout, { users: [...ROLES] })).toBe(false);
    expect(mayCall(user([...ROLES]), { services: ["payout-svc"] })).toBe(false);
  });
});

describe("inScope", () => {
  it("needs both the country and the programme", () => {
    const officer = user(["field_officer"], ["KE"], ["p1"]);
    expect(inScope(officer, { country: "KE", programmeId: "p1" })).toBe(true);
    expect(inScope(officer, { country: "UG", programmeId: "p1" })).toBe(false);
    expect(inScope(officer, { country: "KE", programmeId: "p2" })).toBe(false);
    expect(inScope(officer, { country: "KE" })).toBe(true);
    expect(inScope(officer, { programmeId: "p2" })).toBe(false);
  });

  it("* means all of them, and nothing listed means none", () => {
    const everywhere = user(["auditor"], ["*"], ["*"]);
    expect(inScope(everywhere, { country: "MW", programmeId: "p9" })).toBe(true);
    expect(inScope(user(["verifier"], ["*"]), { country: "KE", programmeId: "p1" })).toBe(false);
    expect(inScope(user(["verifier"], [], ["*"]), { country: "KE" })).toBe(false);
    expect(inScope(user(["donor"]), { country: "KE" })).toBe(false);
  });

  it("does not limit services, which are limited by endpoint", () => {
    expect(inScope(payout, { country: "KE", programmeId: "p1" })).toBe(true);
  });
});
