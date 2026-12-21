import { AppError, type ErrorCode } from "./contract.ts"

/**
 * An AppError plus the HTTP status. The shared codes have no "unauthorized", "too large" or
 * "rate limited", so those use `invalid_input` and clients must go by the status.
 */
export class HttpError extends AppError {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500 | 503, code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(code, message, details)
  }
}
export const invalid = (message: string, details?: Record<string, unknown>) => new HttpError(400, "invalid_input", message, details)
export const unauthorized = () => new HttpError(401, "invalid_input", "Sign in again")
export const tooLarge = (message = "Request is too large") => new HttpError(413, "invalid_input", message)
export const notFound = () => new HttpError(404, "not_found", "Not found")
export const rateLimited = () => new HttpError(429, "invalid_input", "Too many requests. Try again shortly")
export const accountReset = () => new HttpError(409, "conflict", "This account was deleted or has not been set up. Turn sync on again", { reason: "account" })
/** "ahead": the server has lost data (a restore). "expired": deletions this Mac never saw were purged. */
export const cursorReset = (cause: "ahead" | "expired") =>
  new HttpError(409, "conflict", "This Mac is out of step with the cloud. Pull everything again", { reason: "cursor", cause })
