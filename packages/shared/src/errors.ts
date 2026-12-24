import { z } from "zod"

export const errorCode = z.enum([
  "not_found",
  "invalid_input",
  "invalid_url",
  // "github" and "gh_unauthenticated" are about whichever host the pull request is on.
  "tool_missing",
  "gh_unauthenticated",
  "github",
  "network",
  "offline",
  "head_moved",
  "no_model",
  "llm_auth",
  "llm_rate_limit",
  "llm_model_not_found",
  "llm_context_too_long",
  "llm_refused",
  "llm_truncated",
  "llm_unavailable",
  "aborted",
  "timeout",
  "conflict",
  "internal",
])
export type ErrorCode = z.infer<typeof errorCode>

/** The only error type that crosses a module or process boundary. `message` is shown to people. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = "AppError"
  }
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err
  if (err instanceof Error && err.name === "AbortError") return new AppError("aborted", "Stopped")
  return new AppError("internal", err instanceof Error ? err.message : String(err))
}
