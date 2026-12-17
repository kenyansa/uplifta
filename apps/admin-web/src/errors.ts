/** The gateway or the sign-in server said no, or could not be reached (`status` 0). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Nobody knows whether it was done: the same request may be sent again, under the same key. */
export const isUnclear = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 0 ||
    error.status >= 500 ||
    [408, 425, 429].includes(error.status) ||
    error.code === "request_in_progress");
