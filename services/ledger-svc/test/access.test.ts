// Who may call the ledger (spec §5.4), tried with every role and every service.
import type { Role, ServiceName } from "@uplifta/auth";
import { whoMayCall } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { credit, debit, startLedger, wire, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
});
afterAll(() => ledger.close());

const FINANCE: Role[] = ["finance_maker", "finance_approver", "auditor"];
const RULES: Record<string, { users: Role[]; services: ServiceName[] }> = {
  "POST /postings": { users: [], services: ["recon-svc"] },
  "POST /funds/reserve": { users: [], services: ["payout-svc"] },
  "POST /funds/release": { users: [], services: ["payout-svc"] },
  "POST /funds/settle": { users: [], services: ["payout-svc"] },
  "POST /funds/settle-many": { users: [], services: ["payout-svc"] },
  "PUT /programmes/:programme_id/accounts": { users: [], services: ["registry-svc"] },
  "POST /allocations": { users: ["finance_maker", "finance_approver"], services: [] },
  "GET /allocations/waiting": { users: FINANCE, services: [] },
  "GET /gifts/:donation_id": { users: [], services: ["donation-svc"] },
  "POST /refund-holds": { users: [], services: ["donation-svc"] },
  "GET /accounts": { users: FINANCE, services: [] },
  "GET /entries/:id": { users: FINANCE, services: [] },
  "GET /accounts/:code": { users: FINANCE, services: ["payout-svc", "recon-svc"] },
  "GET /accounts/:code/statement": { users: FINANCE, services: ["payout-svc", "recon-svc"] },
  "GET /fx-rates/latest": { users: FINANCE, services: ["payout-svc", "recon-svc"] },
  "GET /fx-rates/:rate_id": { users: FINANCE, services: ["payout-svc", "recon-svc"] },
};

describe("access", () => {
  it("is decided here for every endpoint", () => {
    const guarded = [...ledger.app.access].filter(([, access]) => access !== "public");
    expect(guarded.map(([route]) => route).sort()).toEqual(Object.keys(RULES).sort());
    const open = [...ledger.app.access].filter(([, access]) => access === "public");
    expect(open.map(([route]) => route)).toEqual(["GET /health", "GET /ready", "GET /metrics"]);
  });

  it.each(Object.entries(RULES))("%s", async (route, expected) => {
    const [method = "", pattern = ""] = route.split(" ");
    const url = pattern.replace(/:\w+/, "x");
    const allowed = await whoMayCall(ledger.auth, "ledger-svc", async (headers) => {
      const response = await ledger.app.inject({ method: method as "GET", url, headers });
      return response.statusCode;
    });
    expect(allowed).toEqual({ ...expected, anonymous: false });
  });
});

it("the audit trail names the service that called, not the ledger", async () => {
  const send = async (caller: ServiceName, method: "POST" | "PUT", url: string, payload = {}) => {
    const token = await ledger.auth.serviceToken(caller, "ledger-svc");
    const headers = { authorization: `Bearer ${token}` };
    const response = await ledger.app.inject({ method, url, headers, payload });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return response;
  };
  const actorsOf = async (target: string) => {
    const { rows } = await ledger.pool.query<{ actor: unknown }>(
      "SELECT payload->'payload'->'actor' AS actor FROM outbox WHERE topic = 'audit.events' AND message_key = $1",
      [target],
    );
    return rows.map((row) => row.actor);
  };

  const programmeId = uuidV7();
  await send("registry-svc", "PUT", `/programmes/${programmeId}/accounts`, { country: "KE" });
  expect(await actorsOf(`programme_fund:${programmeId}`)).toEqual([
    { type: "service", id: "registry-svc" },
  ]);

  const toWire = ({ amount, ...line }: ReturnType<typeof debit>) => ({
    ...line,
    amount: wire(amount.amount, amount.currency),
  });
  const posted = await send("recon-svc", "POST", "/postings", {
    source_type: "test",
    source_id: uuidV7(),
    posting_kind: "test",
    lines: [
      toWire(debit("bank_cash:USD", 500n, "USD")),
      toWire(credit(`programme_fund:${programmeId}`, 500n, "USD")),
    ],
  });
  const { entry_id } = posted.json<{ entry_id: string }>();
  expect(await actorsOf(entry_id)).toEqual([{ type: "service", id: "recon-svc" }]);

  const reserved = await send("payout-svc", "POST", "/funds/reserve", {
    reservation_id: uuidV7(),
    programme_id: programmeId,
    amount: wire(100, "USD"),
  });
  const { entry_id: reservation } = reserved.json<{ entry_id: string }>();
  expect(await actorsOf(reservation)).toEqual([{ type: "service", id: "payout-svc" }]);
});
