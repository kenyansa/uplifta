import type { Access, Authenticate } from "@uplifta/auth";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, type App } from "@uplifta/service";
import { z } from "zod";
import type { AnchorStore } from "./anchors.ts";
import { auditEvents } from "./events.ts";
import { verifyChain } from "./verify.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  anchors: AnchorStore;
  authenticate: Authenticate;
}

const READ: Access = { users: ["auditor"] };

const id = z.string().trim().min(1).max(200).optional();
const auditEvent = z.object({
  /** Its place in the chain. */
  seq: z.string(),
  event_id: z.string(),
  occurred_at: z.string(),
  recorded_at: z.string(),
  producer: z.string(),
  trace_id: z.string(),
  actor: z.object({ type: z.string(), id: z.string() }),
  action: z.string(),
  target: z.object({ type: z.string(), id: z.string() }),
  before_hash: z.string().nullable(),
  after_hash: z.string().nullable(),
  reason: z.string().nullable(),
  prev_hash: z.string(),
  hash: z.string(),
});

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
    "/audit/events",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          target_id: id,
          actor_id: id,
          before: z
            .string()
            .regex(/^[1-9][0-9]{0,17}$/)
            .optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({
            events: z.array(auditEvent),
            /** Send it as `before` for the next page; null on the last. */
            next: z.string().nullable(),
          }),
        },
      },
    },
    async ({ query }) => {
      const found = await auditEvents(pool, {
        targetId: query.target_id ?? null,
        actorId: query.actor_id ?? null,
        before: query.before === undefined ? null : BigInt(query.before),
        limit: query.limit + 1,
      });
      const page = found.slice(0, query.limit);
      return {
        events: page.map(({ actor_type, actor_id, target_type, target_id, ...row }) => ({
          ...row,
          actor: { type: actor_type, id: actor_id },
          target: { type: target_type, id: target_id },
        })),
        next: found.length > query.limit ? (page.at(-1)?.seq ?? null) : null,
      };
    },
  );

  app.get(
    "/audit/verify",
    { config: { access: READ }, schema: { response: { 200: verification } } },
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
