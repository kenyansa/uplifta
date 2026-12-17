import { STAFF_ROLES, type Role } from "@uplifta/auth";
import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { add, compare, fxRate, money, type Money } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { Refusal } from "../src/http.ts";
import type { Cycle, Payee, Risk } from "../src/peers.ts";
import { migrationSets } from "../src/server.ts";
import { advanceAll, price, type StepDependencies } from "../src/steps.ts";

const lines: string[] = [];
const logger = createLogger({
  service: "payout-svc",
  destination: { write: (line: string) => lines.push(line) },
});
const tokenOf = (kind: string) => `tok_${kind}_${uuidV7().replaceAll("-", "")}`;
const usd = (minor: bigint) => money(minor, "USD");

/** Stand-ins that behave as the real services' own tests say they do. */
const PAGE = 4;
const registry = {
  cycles: new Map<string, Cycle>(),
  people: [] as Payee[],
  /** Dies when asked for this many pages. */
  diesAfter: Infinity,
  cycle(id: string): Promise<Cycle> {
    const found = registry.cycles.get(id);
    return found === undefined
      ? Promise.reject(new Refusal("registry-svc", "cycle_not_found"))
      : Promise.resolve(found);
  },
  payees(_cycle: string, after: string | null): Promise<{ payees: Payee[]; next: string | null }> {
    if (registry.diesAfter-- <= 0) return Promise.reject(new Error("registry down"));
    const rest = registry.people.filter((p) => after === null || p.beneficiaryId > after);
    const page = rest.slice(0, PAGE);
    const next = rest.length > PAGE ? (page.at(-1)?.beneficiaryId ?? null) : null;
    return Promise.resolve({ payees: page, next });
  },
  payee: () => Promise.resolve(null),
};
const ledger = {
  fund: usd(0n),
  reserved: new Map<string, Money>(),
  asked: [] as string[],
  /** It books the money, and then its answer is lost. */
  losesAnswers: false,
  latestRate: () =>
    Promise.resolve(
      fxRate({ id: "rate-1", from: "KES", to: "USD", numerator: 1n, denominator: 130n }),
    ),
  reserve({ id, amount }: { id: string; programmeId: string; amount: Money }): Promise<void> {
    ledger.asked.push(id);
    if (!ledger.reserved.has(id)) {
      if (compare(amount, ledger.fund) > 0) {
        return Promise.reject(new Refusal("ledger-svc", "insufficient_funds"));
      }
      ledger.fund = add(ledger.fund, money(-amount.amount, "USD"));
      ledger.reserved.set(id, amount);
    }
    return ledger.losesAnswers ? Promise.reject(new Error("timeout")) : Promise.resolve();
  },
};
const risk = {
  down: false,
  holds: new Map<string, string[]>(),
  questions: [] as string[],
  screen({ screeningId, payees }: Parameters<Risk["screen"]>[0]): ReturnType<Risk["screen"]> {
    if (risk.down) return Promise.reject(new Error("risk down"));
    risk.questions.push(screeningId);
    return Promise.resolve(
      payees.flatMap(({ transferId, beneficiaryId }) => {
        const rules = risk.holds.get(beneficiaryId);
        return rules === undefined ? [] : [{ transferId, rules }];
      }),
    );
  },
};

let auth: TestAuth;
let pool: Pool;
let app: App;
let steps: StepDependencies;
let woken = 0;
beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "payout_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "payout-test", max: 20 });
  // 10 payments of KES 1,300, which are 100 dollars, are the most that one person may approve.
  steps = { pool, registry, ledger, risk, logger, secondApproverAbove: usd(10_000n) };
  app = buildApp({
    version: "test",
    logger,
    pool,
    registry,
    ledger,
    authenticate: auth.authenticatorOf("payout-svc"),
    rails: new Map(),
    wake: () => woken++,
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let cycle: Cycle;
beforeEach(async () => {
  await pool.query(
    "TRUNCATE transfer_resolutions, transfer_attempts, transfers, batch_approvals, payout_batches, outbox",
  );
  registry.people = people(10);
  registry.diesAfter = Infinity;
  cycle = {
    id: uuidV7(),
    programmeId: uuidV7(),
    country: "KE",
    amount: money(130_000n, "KES"),
    payOn: "2027-01-15",
  };
  registry.cycles = new Map([[cycle.id, cycle]]);
  ledger.fund = usd(1_000_000n);
  ledger.reserved.clear();
  ledger.asked = [];
  ledger.losesAnswers = false;
  risk.down = false;
  risk.holds.clear();
  risk.questions = [];
  lines.length = 0;
  woken = 0;
});

const people = (count: number): Payee[] =>
  Array.from({ length: count }, () => ({
    beneficiaryId: uuidV7(),
    language: "sw",
    instrumentId: uuidV7(),
    rail: "mpesa-ke" as const,
    numberToken: tokenOf("phone"),
    bankCode: null,
    numberChangedAt: null,
  }));

interface Who {
  id: string;
  roles: Role[];
  countries?: string[];
  programmes?: string[];
}
const maker: Who = { id: "mary", roles: ["finance_maker"] };
const approver: Who = { id: "amos", roles: ["finance_approver"] };
const second: Who = { id: "zawadi", roles: ["finance_approver"] };

interface Body {
  code?: string;
  status: string;
  version: number;
  payable: number | null;
  held: number | null;
  skipped: number;
  total: { amount_minor: string } | null;
  fund_total: { amount_minor: string } | null;
  approvals_needed: number | null;
  approvals: { approver_id: string }[];
  funding_problem: string | null;
  cancel_reason: string | null;
  batches: { batch_id: string }[];
  transfers: { beneficiary_id: string; status: string; held_for: string[] | null }[];
  next: string | null;
}
async function call(who: Who, method: "GET" | "POST", url: string, payload?: object) {
  const token = await auth.userContext(
    { countries: ["*"], programmes: ["*"], ...who },
    "payout-svc",
  );
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: response.statusCode, body: response.json<Body>() };
}
const create = (id = uuidV7(), who = maker, cycleId = cycle.id) =>
  call(who, "POST", "/batches", { batch_id: id, cycle_id: cycleId });
const look = async (id: string) => (await call(maker, "GET", `/batches/${id}`)).body;
const go = () => advanceAll(steps);
/** A batch that waits for approval. */
async function screened(who = maker): Promise<string> {
  const id = uuidV7();
  expect((await create(id, who)).status).toBe(201);
  await go();
  expect((await look(id)).status).toBe("risk_screened");
  return id;
}
const approve = async (id: string, who: Who, version = 2) => {
  const { status, body } = await call(who, "POST", `/batches/${id}/approve`, { version });
  return [status, body.code ?? body.status];
};
const cancel = (id: string, who = maker) =>
  call(who, "POST", `/batches/${id}/cancel`, { reason: "Wrong amount" });
const transfersOf = async (id: string) =>
  (await call(maker, "GET", `/batches/${id}/transfers?limit=500`)).body.transfers;
const actions = async (like = "%") => {
  const { rows } = await pool.query<{ action: string; actor: string }>(
    `SELECT payload->'payload'->>'action' AS action, payload->'payload'->'actor'->>'id' AS actor
       FROM outbox WHERE topic = 'audit.events' AND payload->'payload'->>'action' LIKE $1
      ORDER BY seq`,
    [like],
  );
  return rows.map(({ action, actor }) => `${action.replace("payout_batch.", "")} by ${actor}`);
};

describe("making a batch", () => {
  it("copies whom the cycle pays, has them screened, and adds it up", async () => {
    const id = uuidV7();
    const first = await create(id);
    expect([first.status, first.body.status, first.body.total, woken]).toEqual([
      201,
      "draft",
      null,
      1,
    ]);
    await go();
    expect(await look(id)).toMatchObject({
      status: "risk_screened",
      payable: 10,
      held: 0,
      skipped: 0,
      total: { amount_minor: "1300000" },
      fund_total: { amount_minor: "10000" },
      approvals_needed: 1,
      approvals: [],
    });
    expect((await transfersOf(id)).map((t) => t.beneficiary_id).sort()).toEqual(
      registry.people.map((p) => p.beneficiaryId).sort(),
    );
    const { rows } = await pool.query(
      "SELECT sum(fund_amount)::text AS sum FROM transfers WHERE batch_id = $1",
      [id],
    );
    expect(rows).toEqual([{ sum: "10000" }]);
    expect(await actions()).toEqual(["created by mary", "risk_screened by payout-svc"]);
  });

  it("makes one batch for one id, however often it is asked", async () => {
    const id = uuidV7();
    const answers = await Promise.all([create(id), create(id), create(id)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
    expect((await create(id, { ...maker, id: "moses" })).body.code).toBe("batch_conflict");
    const another = { ...cycle, id: uuidV7() };
    registry.cycles.set(another.id, another);
    expect((await create(id, maker, another.id)).body.code).toBe("batch_conflict");
    expect(await actions()).toEqual(["created by mary"]);
  });

  it("goes on where it was cut off, with nobody twice and nobody left out", async () => {
    registry.people = people(11);
    registry.diesAfter = 2;
    const id = uuidV7();
    await create(id);
    await go();
    expect(await look(id)).toMatchObject({ status: "draft", payable: null });
    expect(await transfersOf(id)).toHaveLength(8);
    registry.diesAfter = Infinity;
    // Two copies of the service at once.
    await Promise.all([go(), go()]);
    expect(await look(id)).toMatchObject({ status: "risk_screened", payable: 11 });
    expect(await actions("%screened")).toHaveLength(1);
  });

  it("counts a page once when two copies of the service read it at one moment", async () => {
    const id = uuidV7();
    await create(id);
    const payees = registry.payees.bind(registry);
    let reading = 0;
    let bothRead: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    registry.payees = async (...asked) => {
      const page = await payees(...asked);
      if (++reading === 2) bothRead();
      await both;
      return page;
    };
    try {
      await Promise.all([go(), go()]);
    } finally {
      registry.payees = payees;
    }
    expect(await look(id)).toMatchObject({ status: "risk_screened", payable: 10, skipped: 0 });
  });

  it("shares out a cost that does not divide evenly, to the cent", async () => {
    cycle.amount = money(100_000n, "KES");
    const id = await screened();
    const { rows } = await pool.query(
      `SELECT fund_amount::text AS cents, count(*)::int AS people FROM transfers
        WHERE batch_id = $1 GROUP BY 1 ORDER BY 1`,
      [id],
    );
    expect((await look(id)).fund_total?.amount_minor).toBe("7692");
    expect(rows).toEqual([
      { cents: "769", people: 8 },
      { cents: "770", people: 2 },
    ]);
  });

  it("shares it out the same in parts, as a batch of 100,000 is", async () => {
    cycle.amount = money(100_000n, "KES");
    steps.priceAtOnce = 3;
    try {
      const id = await screened();
      const { rows } = await pool.query<{ cents: string }>(
        "SELECT fund_amount::text AS cents FROM transfers WHERE batch_id = $1 ORDER BY id",
        [id],
      );
      expect(rows.map(({ cents }) => cents)).toEqual([
        "770",
        "770",
        ...Array<string>(8).fill("769"),
      ]);
    } finally {
      delete steps.priceAtOnce;
    }
  });

  it("goes on only when risk-svc has looked at everyone, and at nobody else", async () => {
    const id = uuidV7();
    await create(id);
    const screen = risk.screen.bind(risk);
    risk.screen = () => Promise.resolve([{ transferId: uuidV7(), rules: ["a_rule"] }]);
    try {
      await go();
    } finally {
      risk.screen = screen;
    }
    await price(steps, id);
    expect(await look(id)).toMatchObject({ status: "draft", payable: null });
    await go();
    expect(await look(id)).toMatchObject({ status: "risk_screened", payable: 10 });
  });

  it("refuses an unknown cycle, and payments of less than a cent", async () => {
    expect(await create(uuidV7(), maker, uuidV7())).toMatchObject({
      status: 404,
      body: { code: "cycle_not_found" },
    });
    cycle.amount = money(10n, "KES");
    expect((await create()).body.code).toBe("amount_too_small");
  });

  it("does nothing while risk-svc is silent: nobody is cleared", async () => {
    risk.down = true;
    const id = uuidV7();
    await create(id);
    await go();
    expect((await look(id)).status).toBe("draft");
    expect(await approve(id, approver, 1)).toEqual([409, "not_waiting_for_approval"]);
    risk.down = false;
    await go();
    expect((await look(id)).status).toBe("risk_screened");
  });

  it("leaves out whom a risk rule holds back, and says why", async () => {
    const [one, two] = registry.people.map((p) => p.beneficiaryId);
    risk.holds.set(one ?? "", ["number_changed"]).set(two ?? "", ["number_changed"]);
    const id = await screened();
    expect(await look(id)).toMatchObject({
      payable: 8,
      held: 2,
      total: { amount_minor: "1040000" },
    });
    const held = (await transfersOf(id)).filter((t) => t.status === "held");
    expect(held.map((t) => t.beneficiary_id).sort()).toEqual([one, two].sort());
    expect(held[0]?.held_for).toEqual(["number_changed"]);
    // Once the rule no longer applies, another batch of the cycle pays them.
    risk.holds.clear();
    const next = await screened();
    expect(await look(next)).toMatchObject({ payable: 2, skipped: 8 });
  });

  it("ends by itself when there is nobody to pay", async () => {
    for (const { beneficiaryId } of registry.people) risk.holds.set(beneficiaryId, ["a_rule"]);
    const id = uuidV7();
    await create(id);
    await go();
    expect(await look(id)).toMatchObject({ status: "cancelled", payable: 0, held: 10 });
    expect((await transfersOf(id)).every((t) => t.status === "held")).toBe(true);
  });
});

describe("nobody is paid twice for a cycle", () => {
  it("when two batches are made of it, also at once", async () => {
    const ids = [uuidV7(), uuidV7()];
    for (const id of ids) await create(id);
    await Promise.all([go(), go()]);
    await go();
    const { rows } = await pool.query<{ each: number; people: number }>(
      `SELECT count(*)::int AS each, count(DISTINCT beneficiary_id)::int AS people
         FROM transfers WHERE status = 'pending'`,
    );
    expect(rows).toEqual([{ each: 10, people: 10 }]);
  });

  it("but a cancelled batch leaves its people free for the next", async () => {
    const id = await screened();
    expect((await cancel(id)).body).toMatchObject({
      status: "cancelled",
      cancel_reason: "Wrong amount",
    });
    expect((await cancel(id)).status).toBe(200);
    expect(await actions("%cancelled")).toEqual(["cancelled by mary"]);
    const next = await screened();
    expect(await look(next)).toMatchObject({ payable: 10, skipped: 0 });
    // The old transfers stay, and nobody can bring them back to life beside the new ones.
    await expect(
      pool.query("UPDATE transfers SET status = 'pending' WHERE batch_id = $1", [id]),
    ).rejects.toThrow("a transfer cannot go from cancelled to pending");
  });

  it("checks steps, and only steps: pricing 100,000 payments must not wait for it", async () => {
    const { rows } = await pool.query<{ definition: string }>(
      `SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
        WHERE tgrelid = 'transfers'::regclass AND tgname = 'check_transfer_step'`,
    );
    expect(rows.map(({ definition }) => definition)).toEqual([
      expect.stringContaining("BEFORE UPDATE OF status ON public.transfers FOR EACH ROW"),
    ]);
  });
});

describe("separation of duties (§5.4)", () => {
  it("the maker cannot approve their own batch, whatever their roles", async () => {
    const both: Who = { id: "mary", roles: ["finance_maker", "finance_approver"] };
    const id = await screened(both);
    expect(await approve(id, both)).toEqual([403, "own_batch"]);
    expect((await look(id)).approvals).toEqual([]);
    // The same two roles on somebody else are fine.
    expect(await approve(id, { ...both, id: "omari" })).toEqual([200, "approved"]);
  });

  it("only a finance approver approves, and only a finance maker makes", async () => {
    const id = await screened();
    const may = (url: string) =>
      whoMayCall(
        auth,
        "payout-svc",
        async (headers) =>
          (await app.inject({ method: "POST", url, headers, payload: {} })).statusCode,
      );
    const only = (...users: Role[]) => ({ users, services: [], anonymous: false });
    expect(await may("/batches")).toEqual(only("finance_maker"));
    expect(await may(`/batches/${id}/approve`)).toEqual(only("finance_approver"));
    expect(await may(`/batches/${id}/cancel`)).toEqual(only("finance_maker", "finance_approver"));
    const makers = STAFF_ROLES.filter((role) => role !== "finance_approver");
    for (const role of makers) {
      expect(await approve(id, { id: "x", roles: [role] }), role).toEqual([403, "forbidden"]);
    }
  });

  it("an admin cannot approve, also with the approver's role", async () => {
    const id = await screened();
    expect(await approve(id, { id: "root", roles: ["admin", "finance_approver"] })).toEqual([
      403,
      "admins_cannot_approve",
    ]);
    expect((await look(id)).approvals).toEqual([]);
  });

  it("a batch above the threshold needs two different people", async () => {
    registry.people = people(11);
    const id = await screened();
    expect((await look(id)).approvals_needed).toBe(2);
    expect(await approve(id, approver)).toEqual([200, "risk_screened"]);
    expect(await approve(id, approver)).toEqual([200, "risk_screened"]);
    await go();
    expect(ledger.asked).toEqual([]);
    expect(await approve(id, maker)).toEqual([403, "forbidden"]);
    expect(await approve(id, second)).toEqual([200, "approved"]);
    expect(await actions("%appro%")).toEqual([
      "approval_given by amos",
      "approval_given by zawadi",
      "approved by zawadi",
    ]);
  });

  it("one person who clicks many times at once is still one person", async () => {
    registry.people = people(11);
    const id = await screened();
    await Promise.all(Array.from({ length: 5 }, () => approve(id, approver)));
    const { status, approvals } = await look(id);
    expect([status, approvals.map((a) => a.approver_id)]).toEqual(["risk_screened", ["amos"]]);
    // And two at once are two.
    const other = { ...second, id: "baraka" };
    const answers = await Promise.all([approve(id, second), approve(id, other)]);
    expect(answers).toContainEqual([200, "approved"]);
    expect(await actions("%.approved")).toHaveLength(1);
  });

  it("approving again after the batch moved on is harmless", async () => {
    const id = await screened();
    await approve(id, approver);
    await go();
    const before = await actions();
    expect(await approve(id, approver)).toEqual([200, "funded"]);
    expect(await approve(id, second)).toEqual([409, "not_waiting_for_approval"]);
    await go();
    expect(await actions()).toEqual(before);
    expect(ledger.asked).toEqual([id]);
  });

  it("people approve what they saw, where they work", async () => {
    const id = await screened();
    expect(await approve(id, approver, 1)).toEqual([409, "batch_changed"]);
    const elsewhere = [{ countries: ["MW"] }, { programmes: [uuidV7()] }];
    for (const scope of elsewhere) {
      expect(await approve(id, { ...approver, ...scope })).toEqual([403, "out_of_scope"]);
      expect((await cancel(id, { ...maker, ...scope })).body.code).toBe("out_of_scope");
      expect((await create(uuidV7(), { ...maker, ...scope })).body.code).toBe("out_of_scope");
      for (const url of [`/batches/${id}`, `/batches/${id}/transfers`]) {
        expect((await call({ ...maker, ...scope }, "GET", url)).body.code).toBe("out_of_scope");
      }
      expect((await call({ ...maker, ...scope }, "GET", "/batches")).body.batches).toEqual([]);
      expect((await call({ ...maker, ...scope }, "POST", `/batches/${id}/fund`)).status).toBe(403);
    }
    const here = { countries: ["KE"], programmes: [cycle.programmeId] };
    expect(await approve(id, { ...approver, ...here })).toEqual([200, "approved"]);
    const mine = await call({ ...maker, ...here }, "GET", "/batches?status=approved");
    expect(mine.body.batches.map((b) => b.batch_id)).toEqual([id]);
    expect((await call(maker, "GET", "/batches?status=draft")).body.batches).toEqual([]);
  });

  it("the database refuses what the code would not do", async () => {
    registry.people = people(11);
    const id = await screened();
    const said = (who: string, made = "mary") =>
      pool.query(
        "INSERT INTO batch_approvals (batch_id, approver_id, maker_id) VALUES ($1, $2, $3)",
        [id, who, made],
      );
    await expect(said("mary")).rejects.toThrow("not_the_maker");
    await expect(said("mary", "somebody")).rejects.toThrow(
      "batch_approvals_batch_id_maker_id_fkey",
    );
    const set = (change: string) =>
      pool.query(`UPDATE payout_batches SET ${change} WHERE id = $1`, [id]);
    await said("amos");
    await expect(set("status = 'approved'")).rejects.toThrow("not enough approvals");
    await expect(set("status = 'funded'")).rejects.toThrow("cannot go from");
    await expect(set("total = total + 1")).rejects.toThrow("does not change");
    await expect(set("approvals_needed = 1")).rejects.toThrow("does not change");
    await expect(set("created_by = 'zawadi'")).rejects.toThrow("does not change");
    await said("zawadi");
    await set("status = 'approved'");
    await set("funding_asked_at = now()");
    await expect(
      set("status = 'cancelled', cancelled_by = 'x', cancel_reason = 'x'"),
    ).rejects.toThrow("may have reserved");
  });
});

describe("the money", () => {
  it("is reserved once, for exactly what was approved", async () => {
    const id = await screened();
    await go();
    expect(ledger.asked).toEqual([]);
    await approve(id, approver);
    await Promise.all([go(), go()]);
    await go();
    expect((await look(id)).status).toBe("funded");
    expect([...ledger.reserved]).toEqual([[id, usd(10_000n)]]);
    expect(await actions("%funded")).toEqual(["funded by payout-svc"]);
    expect((await cancel(id)).body.code).toBe("too_late");
  });

  it("is not there for a batch larger than the fund, until gifts come in", async () => {
    ledger.fund = usd(9_999n);
    const id = await screened();
    await approve(id, approver);
    await go();
    expect(await look(id)).toMatchObject({
      status: "approved",
      funding_problem: "insufficient_funds",
    });
    expect(ledger.reserved.size).toBe(0);
    // It does not spend money that arrives weeks later unless somebody asks.
    ledger.fund = usd(10_000n);
    await go();
    expect(ledger.asked).toHaveLength(1);
    expect((await call(maker, "POST", `/batches/${id}/fund`)).status).toBe(200);
    await go();
    expect(await look(id)).toMatchObject({ status: "funded", funding_problem: null });
    expect(ledger.fund).toEqual(usd(0n));
    expect(await actions("%fund%")).toEqual([
      "funding_refused by payout-svc",
      "funding_asked_again by mary",
      "funded by payout-svc",
    ]);
  });

  it("can be given up after a clear no", async () => {
    ledger.fund = usd(0n);
    const id = await screened();
    expect((await call(maker, "POST", `/batches/${id}/fund`)).body.code).toBe(
      "not_waiting_for_funds",
    );
    await approve(id, approver);
    await go();
    expect((await cancel(id, approver)).body.status).toBe("cancelled");
  });

  it("may have been reserved when no answer came: then nobody cancels, and we ask again", async () => {
    ledger.losesAnswers = true;
    const id = await screened();
    await approve(id, approver);
    await go();
    expect((await look(id)).status).toBe("approved");
    expect((await cancel(id)).body.code).toBe("too_late");
    ledger.losesAnswers = false;
    await go();
    expect((await look(id)).status).toBe("funded");
    expect(ledger.asked).toEqual([id, id]);
    expect(ledger.fund).toEqual(usd(990_000n));
  });
});

it("tells others of every step in order, and never a payout number's token", async () => {
  const id = await screened();
  await approve(id, approver);
  await go();
  const { rows } = await pool.query<{ payload: { aggregate_version: number; payload: Body } }>(
    "SELECT payload FROM outbox WHERE topic = 'payout.batch.events' ORDER BY seq",
  );
  expect(rows.map(({ payload }) => [payload.aggregate_version, payload.payload.status])).toEqual([
    [1, "draft"],
    [2, "risk_screened"],
    [3, "approved"],
    [4, "funded"],
  ]);
  const { rows: sent } = await pool.query<{ text: string }>(
    "SELECT payload::text AS text FROM outbox",
  );
  const answers = JSON.stringify(
    (await call(maker, "GET", `/batches/${id}/transfers`)).body.transfers,
  );
  const all = [...lines, ...sent.map(({ text }) => text), answers].join("\n");
  expect(all).not.toContain("tok_phone");
});

it("gives a batch's transfers in pages", async () => {
  const id = await screened();
  const found: string[] = [];
  let after = "";
  let pages = 0;
  for (;;) {
    const { body } = await call(maker, "GET", `/batches/${id}/transfers?limit=5${after}`);
    found.push(...body.transfers.map((t) => t.beneficiary_id));
    pages++;
    if (body.next === null) break;
    after = `&after=${body.next}`;
  }
  expect([pages, new Set(found).size]).toEqual([2, 10]);
});

it("says how many of a batch's payments are where", async () => {
  const held = registry.people[3]?.beneficiaryId ?? "";
  risk.holds.set(held, ["number_changed_recently"]);
  const id = await screened();
  expect(await look(id)).toMatchObject({ progress: { pending: 9, held: 1 } });
  await cancel(id);
  expect(await look(id)).toMatchObject({ progress: { cancelled: 9, held: 1 } });
});
