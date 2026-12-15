import { add, money, type Money } from "@uplifta/money";
import { z } from "zod";
import { defineEvent } from "../event.ts";
import { accountCode, moneyWire, uuidV7String } from "../wire.ts";

const ledgerLine = z.strictObject({
  account: accountCode,
  side: z.enum(["debit", "credit"]),
  /** Always positive; the side says which way it moves. */
  amount: moneyWire.refine((m) => m.amount > 0n, "a line amount must be more than zero"),
});

/** True when, for every currency, debits equal credits (LED-1). */
function balancedPerCurrency(
  lines: readonly { side: "debit" | "credit"; amount: Money }[],
): boolean {
  const net = new Map<string, Money>();
  for (const { side, amount } of lines) {
    const signed = side === "debit" ? amount : money(-amount.amount, amount.currency);
    const current = net.get(amount.currency);
    net.set(amount.currency, current === undefined ? signed : add(current, signed));
  }
  return [...net.values()].every((m) => m.amount === 0n);
}

/** The lines of one entry: at least two, balanced per currency (LED-1). */
export const ledgerLines = z
  .array(ledgerLine)
  .min(2, "a journal entry needs at least two lines")
  .max(1000)
  .refine(balancedPerCurrency, "debits must equal credits in each currency");

/**
 * A journal entry has been posted (§7). The ledger is the only producer.
 * The schema checks the same rule as the database trigger: at least two
 * lines, and per currency, debits equal credits. A consumer never sees an
 * unbalanced entry, even from a buggy producer.
 */
export const LedgerEntryPostedV1 = defineEvent({
  type: "ledger.entry.posted",
  version: 1,
  topic: "ledger.entries",
  payload: z.strictObject({
    entry_id: uuidV7String,
    /** With source_id and posting_kind: the uniqueness key of a posting (§5.2). */
    source_type: z.string().regex(/^[a-z][a-z_]*$/),
    source_id: z.string().min(1).max(200),
    posting_kind: z.string().regex(/^[a-z][a-z_]*$/),
    /** The locked FX rate used, for conversions (LED-4); otherwise null. */
    fx_rate_id: z.string().min(1).max(100).nullable(),
    lines: ledgerLines,
  }),
});
