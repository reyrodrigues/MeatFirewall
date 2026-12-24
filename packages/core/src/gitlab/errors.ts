/** Turns a failed `glab` run into the typed errors the app shows. */
import { AppError, gitlabHost, toAppError } from "@meatfirewall/shared"
import { NETWORK, NO_ANSWER, OFFLINE } from "../hosts/transient.ts"
import { redact } from "../tools/redact.ts"

const SIGNED_OUT = /\bUnauthenticated\b|glab auth login|no token found/i

export const signedOut = (host: string, details?: Record<string, unknown>) =>
  new AppError("gh_unauthenticated", `GitLab CLI is not signed in to ${host}. Run \`${gitlabHost(host).signIn}\` in a terminal.`, details)

/** What glab said, without the box it draws around "ERROR". */
const plain = (stderr: string) =>
  stderr
    .replace(/^\s*ERROR\s*$/m, "")
    .replace(/\s+/g, " ")
    .trim()

/** Accepts anything thrown by ToolRunner.run. Timeouts, aborts and tool_missing pass through. */
export function classifyGlab(err: unknown, host = "gitlab.com"): AppError {
  const app = toAppError(err)
  const stderr = typeof app.details?.stderr === "string" ? app.details.stderr : undefined
  if (app.code !== "github" || stderr === undefined) return app

  const text = plain(stderr)
  const status = Number(text.match(/\bHTTP (\d{3})\b/)?.[1]) || undefined
  // A refusal with several reasons is printed as a Go map: "glab: map[message:map[body:[can't be blank]]]".
  const said = redact(
    text
      .replace(/^glab: /, "")
      .replace(/\s*\(HTTP \d{3}\)/, "")
      .replace(/map\[|\]\+?/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).slice(0, 500)
  const details = { status, exitCode: app.details?.exitCode }

  if (status === 401 || (!status && SIGNED_OUT.test(text))) return signedOut(host, details)
  if (status === 404) return new AppError("not_found", "Not found on GitLab, or your glab account cannot see it.", details)
  if (status === 429 || /rate limit|retry later/i.test(text))
    return new AppError("github", "GitLab's rate limit was reached. Try again later.", { ...details, rateLimited: true })
  if (!status) {
    if (OFFLINE.test(text)) return new AppError("offline", `Cannot reach ${host}. Check your internet connection.`, details)
    if (NETWORK.test(text) || NO_ANSWER.test(text)) return new AppError("network", `The connection to ${host} failed.`, details)
  }
  if (status && status >= 500) return new AppError("network", `GitLab is not responding (HTTP ${status}).`, details)
  return new AppError("github", said && !/^HTTP \d+$/.test(said) ? `GitLab: ${said}` : "GitLab request failed.", details)
}
