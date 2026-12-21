import { expect, inject, it } from "vitest";
import { createTopics, uniqueTopic } from "../src/index.ts";

const brokers = inject("kafkaBrokers");

it("suites that create the same topics at once all go on", async () => {
  const topics = [uniqueTopic(), uniqueTopic()];
  const all = Array.from({ length: 8 }, () => createTopics(brokers, topics));
  await expect(Promise.all(all)).resolves.toHaveLength(8);
});

it("still says so when a topic cannot be made", async () => {
  await expect(createTopics(brokers, ["a topic name with spaces"])).rejects.toThrow();
});
