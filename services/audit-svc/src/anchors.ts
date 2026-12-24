// Anchors: the chain's last hash, saved every day where the database cannot
// reach it. The chain alone cannot show that its newest rows were deleted, or
// that all of it was rewritten with new hashes. An anchor shows both.
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { z } from "zod";

export interface Anchor {
  seq: bigint;
  hash: string;
  anchoredAt: string;
}

/** Where anchors are kept. Saved ones are never changed or removed. */
export interface AnchorStore {
  save(anchor: Anchor): Promise<void>;
  /** Every anchor, oldest row first. */
  list(): Promise<Anchor[]>;
}

const stored = z.strictObject({
  seq: z.string().regex(/^[1-9][0-9]*$/),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  anchored_at: z.iso.datetime(),
});
const FILE = /^\d{19}\.json$/;
const nameOf = (seq: bigint) => `${seq.toString().padStart(19, "0")}.json`;
const write = ({ seq, hash, anchoredAt }: Anchor) =>
  `${JSON.stringify({ seq: seq.toString(), hash, anchored_at: anchoredAt })}\n`;
const parse = (text: string): Anchor => {
  const anchor = stored.parse(JSON.parse(text));
  return { seq: BigInt(anchor.seq), hash: anchor.hash, anchoredAt: anchor.anchored_at };
};

/**
 * One read-only file per anchor. For the local stack: whoever can write to
 * the directory can still remove them. On AWS, `s3AnchorStore` takes this
 * place.
 */
export function fileAnchorStore(directory: string): AnchorStore {
  return {
    async save(anchor) {
      await mkdir(directory, { recursive: true });
      const name = nameOf(anchor.seq);
      // "wx" fails if the file exists: an anchor is never overwritten.
      const file = await open(join(directory, name), "wx", 0o444);
      try {
        await file.writeFile(write(anchor));
        await file.sync();
      } finally {
        await file.close();
      }
    },
    async list() {
      const names = await readdir(directory).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
      return Promise.all(
        names
          .filter((name) => FILE.test(name))
          .sort()
          .map(async (name) => parse(await readFile(join(directory, name), "utf8"))),
      );
    },
  };
}

/**
 * One object per anchor, in a bucket whose Object Lock keeps each for a set
 * time, whoever asks to delete it (infra/aws/demo/anchors.tf). `prefix` names
 * the chain: a new machine starts a new one, and must not be held against the
 * anchors of the old.
 */
export function s3AnchorStore(options: {
  bucket: string;
  prefix: string;
  client?: Pick<S3Client, "send">;
}): AnchorStore {
  const { bucket: Bucket, client = new S3Client() } = options;
  const prefix = `${options.prefix}/`;
  return {
    async save(anchor) {
      // "*" refuses to write where something is: an anchor is never overwritten.
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: `${prefix}${nameOf(anchor.seq)}`,
          Body: write(anchor),
          ContentType: "application/json",
          IfNoneMatch: "*",
        }),
      );
    },
    async list() {
      const keys: string[] = [];
      let ContinuationToken: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: prefix,
            ...(ContinuationToken === undefined ? {} : { ContinuationToken }),
          }),
        );
        keys.push(...(page.Contents ?? []).map(({ Key = "" }) => Key));
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken !== undefined);
      return Promise.all(
        keys
          .filter((key) => FILE.test(key.slice(prefix.length)))
          .sort()
          .map(async (Key) => {
            const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
            if (Body === undefined) throw new Error(`the anchor ${Key} is empty`);
            return parse(await Body.transformToString());
          }),
      );
    },
  };
}
