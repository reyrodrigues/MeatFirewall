import { createHash } from "node:crypto"
import type { PRFile } from "@meatfirewall/shared"

/**
 * Build a standalone unified diff for one file. Prefers the real `gh pr diff`
 * chunk; falls back to synthesizing headers around the GitHub API patch body.
 */
export function fileDiff(file: PRFile, diffs: Record<string, string>): string | undefined {
  const real = diffs[file.path]
  if (real) return real
  if (!file.patch) return undefined
  const oldPath = file.status === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`
  const newPath = file.status === "removed" ? "/dev/null" : `b/${file.path}`
  return [
    `diff --git a/${file.previousPath ?? file.path} b/${file.path}`,
    `--- ${oldPath}`,
    `+++ ${newPath}`,
    file.patch,
  ].join("\n")
}

/**
 * Fingerprint of a file's change; byte-compatible with the plugin's `diffHashFor`
 * whenever a diff is present, and falls back to `file.sha` for binary/oversized
 * files without a diff so content updates still invalidate verdicts.
 */
export function diffHash(file: PRFile, diff: string | undefined): string {
  return createHash("sha1")
    .update(`${diff ?? file.sha ?? ""}|${file.status}|${file.previousPath ?? ""}`)
    .digest("hex")
    .slice(0, 16)
}
