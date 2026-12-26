// A consumer whose dead-letter topic does not exist tries to set a bad event
// aside for ever, and the events behind it wait. So each one must name a
// topic that `infra:up` creates.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const list = /const CONSUMERS = \[([^\]]*)\]/.exec(read("scripts/infra.ts"))?.[1] ?? "";
const created = [...list.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => `dlq.${name}`);

const consumers = globSync("services/*/src/**/*.ts", { cwd: root }).flatMap((path) => {
  const service = path.split("/")[1] ?? "";
  return [...read(path).matchAll(/createKafkaConsumer\(\{([\s\S]*?)\n\s*\}\);/g)].map(
    ([, options = ""]) => {
      const name = /\bconsumer: (.+),\n/.exec(options)?.[1] ?? "";
      const named = /\bdeadLetterTopic: "([^"]+)"/.exec(options)?.[1];
      return {
        service,
        name,
        // Without a topic of its own, a consumer uses `dlq.<its name>`.
        topic: named ?? (name === "config.service" ? `dlq.${service}` : `dlq.<${name}>`),
      };
    },
  );
});

describe("dead-letter topics", () => {
  it("finds every consumer", () => {
    const calls = globSync("services/*/src/**/*.ts", { cwd: root }).flatMap(
      (path) => read(path).match(/createKafkaConsumer\(/g) ?? [],
    );
    expect(created.length).toBeGreaterThan(0);
    expect(consumers).toHaveLength(calls.length);
  });

  it.each(consumers)("$service, consumer $name: is created by infra:up", ({ topic }) => {
    expect(created).toContain(topic);
  });
});
