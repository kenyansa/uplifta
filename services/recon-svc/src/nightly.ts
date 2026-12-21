// Each night, and on start: read the statements of the days just ended, and
// match them. Days already read are matched again, as late news comes in.
import { RAILS, type Rail } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { matchDay } from "./match.ts";
import { ingest, type Statements } from "./statements.ts";

const DAY_MS = 86_400_000;
/** How far back a night looks. */
export const DAYS_BACK = 3;
/** How long after a day ends before its statement is asked for. */
const SETTLED_MS = 2 * 3_600_000;

/** The ended days of a rail, by its clocks, newest last. */
export function endedDays(statements: Statements, rail: Rail, now: Date): string[] {
  const parser = statements.parsers.get(rail);
  if (parser === undefined) return [];
  const days: string[] = [];
  for (let back = DAYS_BACK; back >= 1; back--) {
    const day = new Date(now.getTime() - back * DAY_MS).toISOString().slice(0, 10);
    const [, to] = parser.statementDay(day);
    if (to.getTime() + SETTLED_MS <= now.getTime()) days.push(day);
  }
  return days;
}

export async function reconcile(
  pool: Pool,
  statements: Statements,
  logger: Logger,
  now = new Date(),
): Promise<void> {
  for (const rail of Object.keys(RAILS) as Rail[]) {
    const parser = statements.parsers.get(rail);
    if (parser === undefined) continue;
    for (const day of endedDays(statements, rail, now)) {
      try {
        await ingest(pool, statements, rail, day);
        const result = await matchDay(pool, rail, day, parser.statementDay(day));
        if (result !== undefined) logger.info(result, "matched a day");
      } catch (error) {
        // The next night tries again; the other rails go on.
        logger.error({ err: error, rail, day }, "could not reconcile a day");
      }
    }
  }
}
