import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { s3AnchorStore, type Anchor } from "../src/anchors.ts";
import { anchorsFrom } from "../src/server.ts";

/** A bucket that lists one key per page, and honours `If-None-Match: *` as S3 does. */
function bucket() {
  const objects = new Map<string, string>();
  const send = (command: unknown): Promise<object> => {
    if (command instanceof PutObjectCommand) {
      const { Key = "", Body, IfNoneMatch } = command.input;
      if (IfNoneMatch === "*" && objects.has(Key)) {
        return Promise.reject(new Error("PreconditionFailed"));
      }
      objects.set(Key, Body as string);
      return Promise.resolve({});
    }
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", ContinuationToken = "0" } = command.input;
      const keys = [...objects.keys()].filter((key) => key.startsWith(Prefix));
      const at = Number(ContinuationToken);
      return Promise.resolve({
        Contents: keys.slice(at, at + 1).map((Key) => ({ Key })),
        ...(at + 1 < keys.length ? { NextContinuationToken: String(at + 1) } : {}),
      });
    }
    if (command instanceof GetObjectCommand) {
      const text = objects.get(command.input.Key ?? "") ?? "";
      return Promise.resolve({ Body: { transformToString: () => Promise.resolve(text) } });
    }
    return Promise.reject(new Error("the store asked for something else"));
  };
  return { objects, client: { send: send as never } };
}

const anchor = (seq: bigint): Anchor => ({
  seq,
  hash: seq.toString(16).padStart(64, "0"),
  anchoredAt: "2026-12-25T02:00:00.000Z",
});

describe("anchors in S3", () => {
  it("come back as they were saved, oldest first, from every page", async () => {
    const { client } = bucket();
    const store = s3AnchorStore({ bucket: "b", prefix: "i-1", client });
    for (const seq of [10n, 2n, 300n]) await store.save(anchor(seq));
    expect(await store.list()).toEqual([anchor(2n), anchor(10n), anchor(300n)]);
  });

  it("are never overwritten", async () => {
    const { client } = bucket();
    const store = s3AnchorStore({ bucket: "b", prefix: "i-1", client });
    await store.save(anchor(1n));
    await expect(store.save({ ...anchor(1n), hash: "f".repeat(64) })).rejects.toThrow(
      "PreconditionFailed",
    );
    expect(await store.list()).toEqual([anchor(1n)]);
  });

  it("of another chain are not mixed in, even if its name starts the same", async () => {
    const { client } = bucket();
    await s3AnchorStore({ bucket: "b", prefix: "i-10", client }).save(anchor(7n));
    expect(await s3AnchorStore({ bucket: "b", prefix: "i-1", client }).list()).toEqual([]);
  });

  it("that cannot be read are an error, not skipped", async () => {
    const { client, objects } = bucket();
    objects.set(`i-1/${"1".padStart(19, "0")}.json`, "{}");
    await expect(s3AnchorStore({ bucket: "b", prefix: "i-1", client }).list()).rejects.toThrow();
  });
});

describe("where anchors go", () => {
  it("needs a name for the chain with a bucket, and some place in production", () => {
    expect(() => anchorsFrom({ AUDIT_ANCHOR_BUCKET: "b" })).toThrow("AUDIT_ANCHOR_PREFIX");
    expect(() => anchorsFrom({ NODE_ENV: "production" })).toThrow("AUDIT_ANCHOR_BUCKET");
  });
});
