/** Turns a failed `gh` run into the typed errors the app shows. */
import { AppError, toAppError } from "@meatfirewall/shared"
import { redact } from "../tools/redact.ts"

const OFFLINE = /no such host|network is unreachable|no route to host|dial tcp: lookup|error connecting to|check your internet connection/i
const NETWORK = /dial tcp|connection refused|connection reset|i\/o timeout|TLS handshake|x509:|\bEOF\b|proxyconnect|context deadline exceeded|Client\.Timeout|broken pipe|stream error|server closed|operation timed out/i
/** How gh reports a request that never got an HTTP answer. */
const NO_ANSWER = /^(Get|Post|Patch|Put|Delete) "https:\/\//m
const SIGNED_OUT = /gh auth login|not logged in|bad credentials|GH_TOKEN environment variable/i

/**
 * Accepts anything thrown by ToolRunner.run. Only a generic gh failure (code "github" with
 * stderr in details) is reclassified; timeouts, aborts and tool_missing pass through.
 */
export function classifyGh(err: unknown): AppError {
  const app = toAppError(err)
  const stderr = typeof app.details?.stderr === "string" ? app.details.stderr : undefined
  if (app.code !== "github" || stderr === undefined) return app

  const status = Number(stderr.match(/\(HTTP (\d{3})\)|\bHTTP (\d{3})\b/)?.slice(1).find(Boolean)) || undefined
  const line = stderr.split("\n").find((l) => l.trim())?.trim() ?? ""
  const said = redact(line.replace(/^gh:\s*/, "").replace(/\s*\(HTTP \d{3}\)\s*$/, "")).slice(0, 500)
  const details = { status, exitCode: app.details?.exitCode }

  if (app.details?.exitCode === 4 || status === 401 || (!status && SIGNED_OUT.test(stderr)))
    return new AppError("gh_unauthenticated", "GitHub CLI is not signed in. Run `gh auth login` in Terminal.", details)
  if (status === 404 || (!status && /could not resolve to a/i.test(stderr)))
    return new AppError("not_found", "Not found on GitHub, or your gh account cannot see it.", details)
  if (status === 429 || /rate limit/i.test(stderr))
    return new AppError("github", "GitHub's rate limit was reached. Try again later.", { ...details, rateLimited: true })
  if (!status) {
    if (OFFLINE.test(stderr)) return new AppError("offline", "Cannot reach GitHub. Check your internet connection.", details)
    if (NETWORK.test(stderr) || NO_ANSWER.test(stderr)) return new AppError("network", "The connection to GitHub failed.", details)
  }
  // A gateway or server error means GitHub cannot be reached, whatever the body says.
  if (status && status >= 500)
    return new AppError("network", `GitHub is not responding (HTTP ${status}).`, details)
  return new AppError("github", said ? `GitHub: ${said}` : "GitHub request failed.", details)
}

/** Failures where showing cached data is better than showing nothing. */
export function isTransient(err: AppError): boolean {
  if (err.code === "network" || err.code === "offline" || err.code === "timeout") return true
  return err.code === "github" && err.details?.rateLimited === true
}
