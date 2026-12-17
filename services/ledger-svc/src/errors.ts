import { HttpProblem } from "@uplifta/service";

const STATUS = {
  unbalanced_entry: 422,
  invalid_conversion: 422,
  unknown_account: 422,
  unknown_fx_rate: 422,
  amount_out_of_range: 422,
  reserved_amount_mismatch: 422,
  reserved_account: 422,
  amount_too_small: 422,
  too_many_gifts: 422,
  account_not_found: 404,
  entry_not_found: 404,
  fx_rate_not_found: 404,
  programme_not_found: 404,
  gift_not_found: 404,
  programme_conflict: 409,
  /** That money is with a programme, and other gifts do not pay for it (D22). */
  gift_already_allocated: 409,
  /** Beneficiaries have it, or are about to. Only the reserve can pay this back (ADR-0007). */
  gift_disbursed: 409,
  /** A refund is not what was held for it, or not what is left of the gift. */
  refund_mismatch: 409,
  /** Money cannot come back from a dispute that never took it. */
  dispute_not_booked: 409,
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
