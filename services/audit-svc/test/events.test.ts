import { createTestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { auditEvent, startChain, type TestChain } from "./helpers.ts";

const auth = await createTestAuth();
const batch = uuidV7();
let chain: TestChain;
let app: App;

beforeAll(async () => {
  chain = await startChain(inject("pgUrl"));
  const target = { type: "payout_batch", id: batch };
  const mary = { type: "user" as const, id: "mary" };
  const amos = { type: "user" as const, id: "amos" };
  await chain.append(auditEvent({ actor: mary, action: "payout_batch.created", target }));
  await chain.append(auditEvent({ actor: mary }));
  await chain.append(auditEvent({ actor: amos, target, reason: null }));
  await chain.append(auditEvent({ actor: amos }));
  app = buildApp({
    version: "test",
    logger: createLogger({ service: "audit-svc", level: "silent" }),
    pool: chain.pool,
    anchors: chain.anchors,
    authenticate: auth.authenticatorOf("audit-svc"),
  });
});
afterAll(async () => {
  await app.close();
  await chain.close();
});

interface Page {
  events: { seq: string; hash: string; prev_hash: string }[];
  next: string | null;
}
async function ask(query: string) {
  const token = await auth.userContext({ roles: ["auditor"] }, "audit-svc");
  const response = await app.inject({
    url: `/audit/events?${query}`,
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.statusCode, body: response.json<Page>() };
}
const seqs = async (query: string) => (await ask(query)).body.events.map(({ seq }) => seq);

describe("the trail", () => {
  it("comes latest first, each row with the hash before it", async () => {
    const { events, next } = (await ask("")).body;
    expect(events.map(({ seq }) => seq)).toEqual(["4", "3", "2", "1"]);
    expect(next).toBeNull();
    events.slice(1).forEach((row, i) => {
      expect(events[i]?.prev_hash).toBe(row.hash);
    });
    expect(events[1]).toMatchObject({
      producer: "payout-svc",
      actor: { type: "user", id: "amos" },
      action: "payout_batch.approved",
      target: { type: "payout_batch", id: batch },
      reason: null,
    });
  });

  it("can be asked about one record, one person, or both", async () => {
    expect(await seqs(`target_id=${batch}`)).toEqual(["3", "1"]);
    expect(await seqs("actor_id=mary")).toEqual(["2", "1"]);
    expect(await seqs(`actor_id=mary&target_id=${batch}`)).toEqual(["1"]);
    expect(await seqs("actor_id=nobody")).toEqual([]);
  });

  it("comes in pages that neither repeat nor leave out a row", async () => {
    const first = (await ask("limit=3")).body;
    expect([first.events.length, first.next]).toEqual([3, "2"]);
    const second = (await ask("limit=3&before=2")).body;
    expect([second.events.map(({ seq }) => seq), second.next]).toEqual([["1"], null]);
  });

  it("refuses a page that cannot be", async () => {
    for (const query of ["before=0", "before=x", "limit=0", "limit=201", "colour=red"]) {
      expect((await ask(query)).status, query).toBe(400);
    }
  });
});
