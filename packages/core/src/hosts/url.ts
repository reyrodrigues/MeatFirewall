/** The address of a pull request, on GitHub or on a GitLab. */
import { parseMRUrl } from "@meatfirewall/shared"
import { tryParsePRUrl, type PRLocation } from "../github/url.ts"

/** `strict`: the canonical address and nothing around it. */
export function parsePRAddress(input: string, opts?: { strict?: boolean }): PRLocation | undefined {
  const github = tryParsePRUrl(input, opts)
  if (github) return github
  const gitlab = parseMRUrl(input)
  if (opts?.strict && gitlab?.url.toLowerCase() !== input.replace(/\/$/, "").toLowerCase()) return undefined
  return gitlab
}
