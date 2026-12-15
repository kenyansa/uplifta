import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@uplifta/logger";
import { Registry } from "prom-client";
import { afterEach, beforeEach, expect, inject, it } from "vitest";
import { createNightly } from "../src/nightly.ts";
import { startChain, type TestChain } from "./helpers.ts";

let chain: TestChain;
beforeEach(async () => {
  chain = await startChain(inject("pgUrl"));
});
afterEach(() => chain.close());

async function runNightly() {
  const lines: string[] = [];
  const registry = new Registry();
  const logger = createLogger({
    service: "audit-svc",
    level: "info",
    destination: { write: (line: string) => lines.push(line) },
  });
  await createNightly({ pool: chain.pool, logger, registry, anchors: chain.anchors })();
  return { logs: lines.join(""), metrics: await registry.metrics() };
}

it("anchors the last row of a sound chain, once", async () => {
  await runNightly(); // nothing to anchor yet
  expect(await chain.anchors.list()).toEqual([]);

  await chain.append();
  await chain.append();
  const { metrics } = await runNightly();
  await runNightly();
  expect(metrics).toContain("audit_chain_intact 1");
  expect((await chain.anchors.list()).map((a) => a.seq)).toEqual([2n]);

  await chain.append();
  await runNightly();
  expect((await chain.anchors.list()).map((a) => a.seq)).toEqual([2n, 3n]);
});

it("reports a broken chain, and never anchors it", async () => {
  await chain.append();
  await chain.append();
  await chain.tamper("UPDATE audit_events SET action = 'nothing.happened' WHERE seq = 1");
  const { logs, metrics } = await runNightly();
  expect(logs).toContain("the audit chain is broken");
  expect(metrics).toContain("audit_chain_intact 0");
  expect(await chain.anchors.list()).toEqual([]);
});

it("never overwrites an anchor, and keeps its file read-only", async () => {
  const anchor = { seq: 7n, hash: "a".repeat(64), anchoredAt: "2026-12-15T02:00:00.000Z" };
  await chain.anchors.save(anchor);
  await expect(chain.anchors.save({ ...anchor, hash: "b".repeat(64) })).rejects.toThrow(/EEXIST/);
  expect(await chain.anchors.list()).toEqual([anchor]);
  const file = await stat(join(chain.anchorDir, `${"7".padStart(19, "0")}.json`));
  expect(file.mode & 0o222).toBe(0);
});
