import type { Authenticate } from "@uplifta/auth";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, type App } from "@uplifta/service";
import { z } from "zod";
import type { AnchorStore } from "./anchors.ts";
import { verifyChain } from "./verify.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  anchors: AnchorStore;
  authenticate: Authenticate;
}

const verification = z.object({
  status: z.enum(["intact", "broken"]),
  checked_rows: z.string(),
  checked_anchors: z.number(),
  head: z.object({ seq: z.string(), hash: z.string() }).nullable(),
  first_break: z
    .object({
      seq: z.string(),
      event_id: z.string().nullable(),
      reason: z.enum(["row_changed", "row_missing", "row_replaced", "anchor_mismatch"]),
    })
    .nullable(),
});

export function buildApp({ version, logger, pool, anchors, authenticate }: Dependencies): App {
  const app = createApp({
    service: "audit-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  app.get(
    "/audit/verify",
    { config: { access: { users: ["auditor"] } }, schema: { response: { 200: verification } } },
    async () => {
      const { intact, checkedRows, checkedAnchors, head, firstBreak } = await verifyChain(
        pool,
        anchors,
      );
      return {
        status: intact ? ("intact" as const) : ("broken" as const),
        checked_rows: checkedRows.toString(),
        checked_anchors: checkedAnchors,
        head: head && { seq: head.seq.toString(), hash: head.hash },
        first_break: firstBreak && {
          seq: firstBreak.seq.toString(),
          event_id: firstBreak.eventId,
          reason: firstBreak.reason,
        },
      };
    },
  );

  return app;
}
