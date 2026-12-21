/**
 * Only fixed words, numbers and route patterns are ever logged: never headers, bodies, URLs,
 * ids or error messages (database errors can quote stored values).
 */
export interface LogEntry { method: string; route: string; status: number; ms: number; error?: string }
export type Log = (entry: LogEntry) => void
export const consoleLog: Log = (entry) => console.log(JSON.stringify(entry))

/** An error's class and, for Postgres, its SQLSTATE. Safe to log. */
export function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  const code = (err as { code?: unknown }).code
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/i.test(code) ? `${err.name}:${code}` : err.name
}
