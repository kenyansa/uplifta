// Anchors: the chain's last hash, saved every day where the database cannot
// reach it. The chain alone cannot show that its newest rows were deleted, or
// that all of it was rewritten with new hashes. An anchor shows both.
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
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

/**
 * One read-only file per anchor. For the local stack: whoever can write to
 * the directory can still remove them. On AWS, S3 Object Lock takes this
 * place (PLAN 5.2).
 */
export function fileAnchorStore(directory: string): AnchorStore {
  return {
    async save({ seq, hash, anchoredAt }) {
      await mkdir(directory, { recursive: true });
      const name = `${seq.toString().padStart(19, "0")}.json`;
      // "wx" fails if the file exists: an anchor is never overwritten.
      const file = await open(join(directory, name), "wx", 0o444);
      try {
        const body = { seq: seq.toString(), hash, anchored_at: anchoredAt };
        await file.writeFile(`${JSON.stringify(body)}\n`);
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
          .map(async (name) => {
            const anchor = stored.parse(JSON.parse(await readFile(join(directory, name), "utf8")));
            return { seq: BigInt(anchor.seq), hash: anchor.hash, anchoredAt: anchor.anchored_at };
          }),
      );
    },
  };
}
