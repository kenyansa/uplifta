/** Every way a money operation can be refused. Callers branch on `code`, not on the message. */
export type MoneyErrorCode =
  | "UNKNOWN_CURRENCY"
  | "INVALID_AMOUNT"
  | "TOO_MANY_DECIMALS"
  | "OUT_OF_RANGE"
  | "CURRENCY_MISMATCH"
  | "INVALID_RATIOS"
  | "INVALID_RATE";

export class MoneyError extends Error {
  readonly code: MoneyErrorCode;

  constructor(code: MoneyErrorCode, message: string) {
    super(message);
    this.name = "MoneyError";
    this.code = code;
  }
}
