import { createHash } from "node:crypto"
import type { PRFile } from "@meatfirewall/shared"
import { diffFromPatch } from "../github/diff.ts"

/**
 * Build a standalone unified diff for one file. Prefers the real `gh pr diff`
 * chunk; falls back to synthesizing headers around the GitHub API patch body.
 */
export function fileDiff(file: PRFile, diffs: Record<string, string>): string | undefined {
  return (Object.hasOwn(diffs, file.path) ? diffs[file.path] : undefined) || diffFromPatch(file)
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
