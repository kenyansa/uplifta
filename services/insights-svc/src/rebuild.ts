// Drops Insights' read models and has them built again from the start of
// every topic (§10, ADR-0014). Run it with the service stopped: the next
// start reads as a new consumer group, from the earliest event kept.
import type { Pool, Queryable } from "@uplifta/db";
import { withTransaction } from "@uplifta/db";

/** Every read model: what a rebuild empties. */
export const READ_MODELS = [
  "ledger_flows",
  "programmes",
  "gifts",
  "gift_allocations",
  "allocation_reversals",
  "beneficiaries",
  "transfers",
  "fraud_cases",
  "recon_cases",
  "recon_runs",
  "freshness",
] as const;

/** The consumer group that builds this generation of the models. */
export async function consumerName(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ number: number }>("SELECT number FROM generation");
  const generation = rows[0]?.number ?? 1;
  return generation === 1 ? "insights-svc" : `insights-svc-g${String(generation)}`;
}

/** Empties the models and the inbox, and moves on to the next generation. */
export async function rebuild(pool: Pool): Promise<string> {
  return withTransaction(pool, async (client) => {
    await client.query(`TRUNCATE ${READ_MODELS.join(", ")}, inbox, inbox_aggregate_versions`);
    await client.query("UPDATE generation SET number = number + 1");
    return consumerName(client);
  });
}
