import { AppError, toAppError, type ErrorCode } from "@meatfirewall/shared"

const SECRETS = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|\b(?:gh[opsur]|github_pat)_[A-Za-z0-9_]{8,}|\bgl[a-z]{2,8}-[A-Za-z0-9_.-]{16,}|\bAIza[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g

export const GENERIC_ERROR = "Something went wrong in MeatFirewall. The logs have more detail."

/**
 * The code and message that may leave the process. `internal` messages are replaced: `toAppError`
 * copies the message of any Error into them, and that can hold code, prompts or keys.
 */
export function safeError(err: unknown): { code: ErrorCode; message: string } {
  const e = toAppError(err)
  if (e.code === "internal") return { code: "internal", message: GENERIC_ERROR }
  return { code: e.code, message: e.message.replace(SECRETS, "[redacted]").slice(0, 500) }
}

/** What may be logged about an unexpected error: its class and code, never its message. */
export function errorInfo(err: unknown): Record<string, unknown> {
  return err instanceof AppError ? { code: err.code } : { error: err instanceof Error ? err.name : typeof err }
}
