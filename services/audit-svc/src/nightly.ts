import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { Gauge, type Registry } from "prom-client";
import type { AnchorStore } from "./anchors.ts";
import { verifyChain } from "./verify.ts";

export interface NightlyOptions {
  pool: Pool;
  logger: Logger;
  registry: Registry;
  anchors: AnchorStore;
}

/**
 * Verifies the chain, then anchors its last row. A broken chain is never
 * anchored, since that would vouch for the tampering.
 */
export function createNightly({ pool, logger, registry, anchors }: NightlyOptions) {
  const intact = new Gauge({
    name: "audit_chain_intact",
    help: "1 if the last verification found the audit chain intact, 0 if it was broken",
    registers: [registry],
  });
  const lastRun = new Gauge({
    name: "audit_chain_verified_timestamp_seconds",
    help: "When the audit chain was last verified",
    registers: [registry],
  });

  return async function runNightly(): Promise<void> {
    try {
      const result = await verifyChain(pool, anchors);
      intact.set(result.intact ? 1 : 0);
      lastRun.setToCurrentTime();
      const { head, firstBreak } = result;
      if (firstBreak !== null) {
        logger.error(
          {
            seq: firstBreak.seq.toString(),
            event_id: firstBreak.eventId,
            reason: firstBreak.reason,
          },
          "the audit chain is broken",
        );
        return;
      }
      if (head === null) return;
      const known = await anchors.list();
      if (!known.some((anchor) => anchor.seq === head.seq)) {
        await anchors.save({ ...head, anchoredAt: new Date().toISOString() });
      }
      logger.info({ seq: head.seq.toString() }, "the audit chain is intact and anchored");
    } catch (error) {
      logger.error({ err: error }, "could not verify and anchor the audit chain");
    }
  };
}
