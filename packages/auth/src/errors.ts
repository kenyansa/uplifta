export type AuthErrorCode =
  | "invalid_token"
  | "token_expired"
  /** A staff member signed in without their second factor. */
  | "mfa_required"
  /** The token could not be checked: the identity provider's keys are out of reach. */
  | "auth_unavailable";

/** The message says why, for logs. It is never sent to the caller. */
export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AuthError";
    this.code = code;
  }
}
