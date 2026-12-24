/** Which GitLabs the person's `glab` knows, and who is signed in there. */
import { AppError, validHostname } from "@meatfirewall/shared"
import type { ToolRunner } from "../ports.ts"

export interface GitLabLogin {
  host: string
  login: string | null
}

/** `glab auth status` prints each host on a line of its own, with what it found indented below. */
export function parseAuthStatus(text: string): GitLabLogin[] {
  const out: GitLabLogin[] = []
  for (const line of text.split("\n")) {
    const host = line.trimEnd().toLowerCase()
    if (/^\S/.test(line) && validHostname(host)) out.push({ host, login: null })
    const login = /^\s+\S+\s+Logged in to \S+ as (\S+)/.exec(line)?.[1]
    if (login && out.length) out.at(-1)!.login = login
  }
  return out
}

/** Exits 1 when any host is signed out, having printed them all. */
export async function readLogins(tools: Pick<ToolRunner, "run">): Promise<GitLabLogin[]> {
  try {
    const { stdout, stderr } = await tools.run("glab", ["auth", "status"], { timeoutMs: 20_000 })
    return parseAuthStatus(`${stdout}\n${stderr}`)
  } catch (err) {
    if (!(err instanceof AppError) || typeof err.details?.stderr !== "string") throw err
    return parseAuthStatus(`${String(err.details.stdout ?? "")}\n${err.details.stderr}`)
  }
}
