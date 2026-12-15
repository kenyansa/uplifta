import { HttpProblem } from "@uplifta/service";

const STATUS = {
  unbalanced_entry: 422,
  invalid_conversion: 422,
  unknown_account: 422,
  unknown_fx_rate: 422,
  amount_out_of_range: 422,
  reserved_amount_mismatch: 422,
  reserved_account: 422,
  account_not_found: 404,
  fx_rate_not_found: 404,
  /** The fund or float does not hold enough (LED-6). */
  insufficient_funds: 409,
  /** The posting key was already used for a different entry (§5.2). */
  posting_conflict: 409,
} as const;

export type LedgerErrorCode = keyof typeof STATUS;

/** A refused ledger operation. Nothing was written. */
export class LedgerError extends HttpProblem {
  constructor(code: LedgerErrorCode, detail: string) {
    super(STATUS[code], code, detail);
    this.name = "LedgerError";
  }
}
