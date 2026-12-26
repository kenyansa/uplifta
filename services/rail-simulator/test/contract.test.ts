// Every rail behind its adapter, against the simulator: the same promises for
// each (CLAUDE.md §18). A rail connected to a real sandbox must keep them too.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { PAYOUT_CURRENCY, RAILS, type Rail } from "@uplifta/contracts";
import { minorUnitScale, money } from "@uplifta/money";
import {
  CallbackRefused,
  RailUnclear,
  StatementError,
  simulatedRails,
  type Destination,
  type PayoutRail,
} from "@uplifta/rails";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ALL_RAILS, DEFAULTS, changeSettings, type Settings } from "../src/settings.ts";
import { SECRET, startSimulator, type Received } from "./helpers.ts";

const TIMEOUT_MS = 700;
const CODE = { KE: "254", UG: "256", TZ: "255", MW: "265", BW: "267" } as const;

let world: Awaited<ReturnType<typeof startSimulator>>;
let rails: ReadonlyMap<Rail, PayoutRail>;
beforeAll(async () => {
  world = await startSimulator();
  rails = simulatedRails({
    baseUrl: world.baseUrl,
    secret: SECRET,
    callbackBaseUrl: world.callbackBaseUrl,
    timeoutMs: TIMEOUT_MS,
  });
});
afterAll(() => world.stop());

describe.each(ALL_RAILS)("%s", (name) => {
  const { country, pays } = RAILS[name];
  const currency = PAYOUT_CURRENCY[country];
  const callsBack = name !== "mpesa-tz";
  const to: Destination =
    pays === "account"
      ? { account: "0100123456789", bankCode: "BANK01" }
      : { phone: `+${CODE[country]}${country === "BW" ? "71234567" : "712345678"}` };
  const units = (n: bigint) => money(n * minorUnitScale(currency), currency);
  const order = (reference: string = randomUUID()) => ({ reference, amount: units(1500n), to });
  const tenMinutesAgo = () => new Date(Date.now() - 600_000);

  let rail: PayoutRail;
  const behave = (settings: Partial<Settings>) =>
    changeSettings(
      world.pool,
      name,
      { ...DEFAULTS, latency_ms: 0, settle_ms: 0, ...settings },
      { type: "user", id: "tester" },
    );
  beforeEach(async () => {
    const found = rails.get(name);
    if (found === undefined) throw new Error("no such rail");
    rail = found;
    await behave({});
  });

  const hear = ({ path, body }: Received) => {
    const [, , of, kind = "", reference = "", secret = ""] = path.split("/");
    expect(of).toBe(name);
    return rail.parseCallback({ params: { kind, reference, secret }, body });
  };
  /** The callbacks about a payment so far. Others may still come from earlier tests. */
  const about = (reference: string) =>
    world.received.filter(({ path, body }) => (path + body).includes(reference));
  const callbacks = async (reference: string, count: number) => {
    await expect.poll(() => about(reference).length, { timeout: 5000 }).toBe(count);
    return about(reference).map(hear);
  };
  /** Asks the rail, and waits for the callback if it answers with one. */
  const ask = async (reference: string, sentAt = tenMinutesAgo()) => {
    const answers = () => about(reference).filter(({ path }) => path.includes("/status/"));
    const before = answers().length;
    const status = await rail.queryStatus({ reference, sentAt });
    if (status.state !== "asked") return status;
    await expect.poll(() => answers().length, { timeout: 5000 }).toBe(before + 1);
    const answer = answers().at(-1);
    return answer && hear(answer).status;
  };
  const paymentsMade = async (reference: string) => {
    const { rows } = await world.pool.query<{ outcome: string }>(
      "SELECT outcome FROM payments WHERE rail = $1 AND reference = $2",
      [name, reference],
    );
    return rows.map(({ outcome }) => outcome);
  };

  it("pays, and says so when asked, with one id and the right amount", async () => {
    const sent = order();
    const first = await rail.submit(sent);
    expect(first.state).toBe(callsBack ? "pending" : "paid");
    const asked = await ask(sent.reference);
    if (asked?.state !== "paid") throw new Error("not paid");
    expect(asked.railId).toMatch(/^[A-Z0-9]{12}$/);
    if (first.state === "paid") expect(first.railId).toBe(asked.railId);
    if (asked.amount !== undefined) expect(asked.amount).toEqual(sent.amount);
    expect(await paymentsMade(sent.reference)).toEqual(["paid"]);
  });

  it.runIf(callsBack)("is pending until the rail has finished", async () => {
    await behave({ settle_ms: 60_000 });
    const sent = order();
    expect(await rail.submit(sent)).toEqual({ state: "pending" });
    expect(await ask(sent.reference)).toEqual({ state: "pending" });
  });

  it("an answer lost after the payment was made is unclear, and the status query finds it", async () => {
    await behave({ lost_answers: 100, lost_callbacks: 100 });
    const sent = order();
    await expect(rail.submit(sent)).rejects.toThrow(RailUnclear);
    expect((await ask(sent.reference))?.state).toBe("paid");
    expect(await paymentsMade(sent.reference)).toHaveLength(1);
  });

  it("a lost request is unclear too, and only certain once the attempt is old enough", async () => {
    await behave({ lost_requests: 100 });
    const sent = order();
    await expect(rail.submit(sent)).rejects.toThrow(RailUnclear);
    expect(await ask(sent.reference, new Date())).toEqual({ state: "pending" });
    expect(await ask(sent.reference)).toEqual({ state: "failed", code: "not_received" });
    expect(await paymentsMade(sent.reference)).toEqual([]);
  });

  it("the same attempt sent twice, or at once, is paid once and never called failed", async () => {
    const sent = order();
    const answers = [
      ...(await Promise.all([rail.submit(sent), rail.submit(sent)])),
      await rail.submit(sent),
    ];
    for (const { state } of answers) expect(["pending", "paid"]).toContain(state);
    expect(await paymentsMade(sent.reference)).toEqual(["paid"]);
  });

  it.each([
    ["insufficient_float", { insufficient_float: 100 }],
    ["account_not_found", { unknown_accounts: 100 }],
  ] as const)("says %s, and that no money moved", async (code, settings) => {
    await behave(settings);
    const sent = order();
    const first = await rail.submit(sent);
    if (!callsBack) {
      expect(first).toEqual({ state: "failed", code });
    } else {
      expect(first).toEqual({ state: "pending" });
      const [told] = await callbacks(sent.reference, 1);
      expect(told?.reference).toBe(sent.reference);
      // Airtel's callback does not say why.
      expect(told?.status).toEqual({
        state: "failed",
        code: name.startsWith("airtel") ? "refused" : code,
      });
    }
    expect((await ask(sent.reference))?.state).toBe("failed");
  });

  it.runIf(callsBack)("calls back once, with the same id as the status query", async () => {
    const sent = order();
    await rail.submit(sent);
    const [told] = await callbacks(sent.reference, 1);
    await sleep(150);
    expect(about(sent.reference)).toHaveLength(1);
    expect(told?.reference).toBe(sent.reference);
    expect(await ask(sent.reference)).toMatchObject({
      state: "paid",
      railId: told?.status.state === "paid" ? told.status.railId : "none",
    });
  });

  it.runIf(callsBack)("a callback that comes twice says the same twice", async () => {
    await behave({ duplicate_callbacks: 100 });
    const sent = order();
    await rail.submit(sent);
    const [one, two] = await callbacks(sent.reference, 2);
    expect(one?.status.state).toBe("paid");
    expect(two).toEqual(one);
  });

  it.runIf(callsBack)("a result can come before the answer, and old news after it", async () => {
    await behave({ early_callbacks: 100, settle_ms: 60_000 });
    const sent = order();
    expect(await rail.submit(sent)).toEqual({ state: "pending" });
    expect(about(sent.reference).map(hear)).toMatchObject([{ status: { state: "paid" } }]);
    if (name === "mpesa-ke") return; // It reports no progress.
    const [, late] = await callbacks(sent.reference, 2);
    expect(late).toEqual({ reference: sent.reference, status: { state: "pending" } });
  });

  it.runIf(callsBack)("a lost callback never comes, and the status query finds out", async () => {
    await behave({ lost_callbacks: 100 });
    const sent = order();
    await rail.submit(sent);
    await sleep(150);
    expect(about(sent.reference)).toEqual([]);
    expect((await ask(sent.reference))?.state).toBe("paid");
  });

  it.runIf(callsBack)("refuses callbacks at an address it did not give out", async () => {
    const sent = order();
    await rail.submit(sent);
    await callbacks(sent.reference, 1);
    const [real] = about(sent.reference);
    if (real === undefined) throw new Error("no callback");
    const [, , , kind = "", reference = "", secret = ""] = real.path.split("/");
    const forged = [
      { kind, reference, secret: secret.replace(/.$/, (end) => (end === "0" ? "1" : "0")) },
      { kind, reference, secret: "" },
      { kind: kind === "status" ? "result" : "status", reference, secret },
      { kind, reference: randomUUID(), secret },
    ];
    for (const params of forged) {
      expect(() => rail.parseCallback({ params, body: real.body })).toThrow(CallbackRefused);
    }
    const params = { kind, reference, secret };
    expect(() => rail.parseCallback({ params, body: "{}" })).toThrow(CallbackRefused);
    expect(() => rail.parseCallback({ params, body: "not json" })).toThrow(CallbackRefused);
    // An address for one payment does not take news about another.
    if (reference === sent.reference) {
      const other = real.body.replaceAll(sent.reference, randomUUID());
      expect(() => rail.parseCallback({ params, body: other })).toThrow(CallbackRefused);
    }
  });

  it("refuses what it cannot pay before sending anything", async () => {
    const { min, max } = rail.limits();
    const nothing = { state: "failed", code: "amount_not_allowed" };
    const tooMuch = money(max.amount + minorUnitScale(currency), currency);
    const tooLittle = money(min.amount - minorUnitScale(currency), currency);
    const amounts = [tooMuch, tooLittle, money(150_000n, "USD")];
    if (minorUnitScale(currency) > 1n) amounts.push(money(150_050n, currency));
    for (const amount of amounts) {
      const sent = { ...order(), amount };
      expect(await rail.submit(sent)).toEqual(nothing);
      expect(await paymentsMade(sent.reference)).toEqual([]);
    }
    const wrong: Destination[] = [
      pays === "phone"
        ? { account: "0100123456789", bankCode: "BANK01" }
        : { phone: "+254712345678" },
      { phone: "+14155550100" },
      { phone: "0712345678" },
    ];
    for (const elsewhere of wrong) {
      expect(await rail.submit({ ...order(), to: elsewhere })).toEqual({
        state: "failed",
        code: "wrong_destination",
      });
    }
    await expect(rail.submit(order("not-a-uuid"))).rejects.toThrow(TypeError);
    for (const amount of [min, max]) {
      const { state } = await rail.submit({ ...order(), amount });
      expect(["pending", "paid"]).toContain(state);
    }
  });

  it("knows whose account it is, where the provider can tell", async () => {
    if (name === "mpesa-ke") {
      // Only once it has paid.
      const sent = order();
      await rail.submit(sent);
      const [told] = await callbacks(sent.reference, 1);
      expect(told?.status).toMatchObject({
        accountName: expect.stringMatching(/^\w+ \w+$/) as unknown,
      });
    }
    if (rail.lookupAccountName === undefined) {
      expect(["mpesa-ke", "mpesa-tz"]).toContain(name);
      return;
    }
    const right = await rail.lookupAccountName(to);
    expect(right).toMatch(/^\w+ \w+$/);
    expect(await rail.lookupAccountName(to)).toBe(right);
    await behave({ wrong_names: 100 });
    const wrong = await rail.lookupAccountName(to);
    expect(wrong).toMatch(/^\w+ \w+$/);
    expect(wrong).not.toBe(right);
    await behave({ unknown_accounts: 100 });
    expect(await rail.lookupAccountName(to)).toBeUndefined();
  });

  it("its statement lists each payment that was made, once, and no other", async () => {
    const before = Date.now();
    const paid = [order(), order()];
    for (const one of paid) await rail.submit(one);
    await behave({ insufficient_float: 100 });
    const unpaid = order();
    await rail.submit(unpaid);

    // One a day, by the clock where the rail is. Midnight there may just have gone by.
    const hours = country === "MW" || country === "BW" ? 2 : 3;
    const days = [before, Date.now()].map((time) =>
      new Date(time + hours * 3_600_000).toISOString().slice(0, 10),
    );
    const lines: ReturnType<typeof rail.parseStatement> = [];
    for (const day of new Set(days)) {
      const response = await world.app.inject({
        url: `/statements/${name}/${day}`,
        headers: {
          authorization: `Bearer ${await world.auth.serviceToken("recon-svc", "rail-simulator")}`,
        },
      });
      expect(response.statusCode).toBe(200);
      lines.push(...rail.parseStatement(response.body));
    }
    for (const { reference, amount } of paid) {
      const found = lines.filter((line) => line.reference === reference);
      expect(found).toHaveLength(1);
      const status = await ask(reference);
      expect(found[0]).toMatchObject({ amount, railId: status?.state === "paid" && status.railId });
      const at = found[0]?.at.getTime() ?? 0;
      expect(at).toBeGreaterThanOrEqual(before - 1000);
      expect(at).toBeLessThanOrEqual(Date.now());
    }
    expect(lines.map((line) => line.reference)).not.toContain(unpaid.reference);
    expect(() => rail.parseStatement("a,b\r\n1,2\r\n")).toThrow(StatementError);
  });

  it("no phone number, account or name is stored or logged", async () => {
    await rail.submit(order());
    if (rail.lookupAccountName !== undefined) await rail.lookupAccountName(to);
    const number = "phone" in to ? to.phone.slice(4) : to.account;
    const { rows } = await world.pool.query(
      "SELECT p::text FROM payments p UNION ALL SELECT c::text FROM callbacks c",
    );
    expect(JSON.stringify(rows)).not.toContain(number);
    expect(world.lines.join("")).not.toContain(number);
    expect(world.lines.join("")).not.toMatch(/cbs_[0-9a-f]/);
  });
});

describe("a rail that cannot be reached", () => {
  it("was never sent anything, so the same attempt can go out later", async () => {
    // A port that was free a moment ago.
    const closed = createServer().listen(0, "127.0.0.1");
    await once(closed, "listening");
    const port = (closed.address() as AddressInfo).port;
    closed.close();
    const nowhere = simulatedRails({
      baseUrl: `http://127.0.0.1:${String(port)}`,
      secret: SECRET,
      callbackBaseUrl: world.callbackBaseUrl,
    });
    for (const [name, rail] of nowhere) {
      const { country, pays } = RAILS[name];
      const currency = PAYOUT_CURRENCY[country];
      const sent = {
        reference: randomUUID(),
        amount: money(1500n * minorUnitScale(currency), currency),
        to:
          pays === "account"
            ? { account: "0100123456789", bankCode: "BANK01" }
            : { phone: `+${CODE[country]}${country === "BW" ? "71234567" : "712345678"}` },
      };
      expect(await rail.submit(sent), name).toEqual({ state: "not_sent" });
      const asked = rail.queryStatus({ reference: sent.reference, sentAt: new Date(0) });
      await expect(asked, name).rejects.toThrow(RailUnclear);
    }
  });

  it("nor when it does not know us", async () => {
    const strangers = simulatedRails({
      baseUrl: world.baseUrl,
      secret: "another secret that is long enough for this",
      callbackBaseUrl: world.callbackBaseUrl,
    });
    const sent = {
      reference: randomUUID(),
      amount: money(150_000n, "KES"),
      to: { phone: "+254712345678" },
    };
    for (const name of ["mpesa-ke", "airtel-ke"] as const) {
      expect(await strangers.get(name)?.submit(sent), name).toEqual({ state: "not_sent" });
    }
    const bank = { ...sent, to: { account: "0100123456789", bankCode: "BANK01" } };
    expect(await strangers.get("bank-ke")?.submit(bank)).toEqual({ state: "not_sent" });
  });
});
