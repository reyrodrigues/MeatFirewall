/** The page of a file or a line on GitHub or GitLab. */
import { codeHostOf } from "./host.ts"
import type { DiffLine } from "./lines.ts"

export interface PageOf {
  prUrl: string
  /** The commit being reviewed, so that the page shows the same code. */
  headSha?: string
  path: string
  /** The change removes the file, so that commit no longer has it. */
  removed?: boolean
  /** From `pathDigest`: how the host names the file on the page with the changes. */
  digest?: string
  line?: Pick<DiffLine, "side" | "line" | "other">
}

/** These are shown formatted, without line numbers, unless asked otherwise. */
const FORMATTED = /\.(md|mdx|markdown|rst|adoc|asciidoc|org|textile|ipynb|csv|tsv|svg)$/i
const SHA = /^[0-9a-f]{7,64}$/i

/**
 * What is there after the change is shown in the file itself. A removed line or file is only
 * in the pull request's changes, so it opens there.
 */
export function pageOf({ prUrl, headSha, path, removed, digest, line }: PageOf): string {
  const gitlab = codeHostOf(prUrl).kind === "gitlab"
  const pr = prUrl.replace(/\/+$/, "")
  if (headSha && SHA.test(headSha) && !removed && line?.side !== "old") {
    const repo = pr.replace(gitlab ? /\/-\/merge_requests\/\d+$/ : /\/pull\/\d+$/, "")
    const file = `${repo}${gitlab ? "/-" : ""}/blob/${headSha}/${path.split("/").map(encodeURIComponent).join("/")}`
    return line ? `${file}${FORMATTED.test(path) ? "?plain=1" : ""}#L${line.line}` : file
  }
  const changes = `${pr}/${gitlab ? "diffs" : "files"}`
  if (!digest) return changes
  if (!gitlab) return `${changes}#diff-${digest}${line ? `${line.side === "old" ? "L" : "R"}${line.line}` : ""}`
  // GitLab names a line by its numbers before and after the change.
  return `${changes}#${digest}${line ? (line.side === "old" ? `_${line.line}_${line.other}` : `_${line.other}_${line.line}`) : ""}`
}

export async function pathDigest(prUrl: string, path: string): Promise<string> {
  const hash = await crypto.subtle.digest(codeHostOf(prUrl).kind === "gitlab" ? "SHA-1" : "SHA-256", new TextEncoder().encode(path))
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")
}
