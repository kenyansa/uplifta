import { expect, it } from "vitest";
import { isPublished } from "./lib/tunnel.ts";

const answer = (body: unknown) => () => Promise.resolve(Response.json(body));

it("knows whether a tunnel's address can be looked up", async () => {
  const url = "https://some-words.trycloudflare.com";
  expect(await isPublished(url, answer({ Status: 0 }))).toBe(true);
  expect(await isPublished(url, answer({ Status: 3 }))).toBe(false);
  expect(await isPublished(url, () => Promise.reject(new Error("no network")))).toBe(false);
});
