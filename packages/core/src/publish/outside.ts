/**
 * Comments on lines that the diff leaves out. A host takes none there, so they go on the nearest line of the
 * diff and say which lines they mean. GitHub shows the code of a link that stands on a line of its own.
 */
import { codeHostOf, lineName, pageOf, type LineComment } from "@meatfirewall/shared"

const SUGGESTED = /^ {0,3}(`{3,}|~{3,})suggestion\b.*\n([\s\S]*?)^ {0,3}\1[`~]*[ \t]*$/gm

/** GitHub would put a suggestion in place of the line the comment is on, which is another one. As a diff it can only be read. */
export function suggestionsAsDiff(body: string, code: string): string {
  const before = code.split("\n")
  return body.replace(SUGGESTED, (_, _fence: string, inside: string) => {
    const after = inside ? inside.replace(/\n$/, "").split("\n") : []
    const most = Math.min(before.length, after.length)
    let top = 0
    while (top < most && before[top] === after[top]) top++
    let end = 0
    while (end < most - top && before.at(-1 - end) === after.at(-1 - end)) end++
    const lines = [
      ...before.slice(0, top).map((l) => ` ${l}`),
      ...before.slice(top, before.length - end).map((l) => `-${l}`),
      ...after.slice(top, after.length - end).map((l) => `+${l}`),
      ...before.slice(before.length - end).map((l) => ` ${l}`),
    ].join("\n")
    const fence = "`".repeat(Math.max(3, ...(lines.match(/`+/g) ?? []).map((r) => r.length + 1)))
    return `${fence}diff\n${lines}\n${fence}`
  })
}

/** GitLab wants to be told how many lines above the commented one go too. */
export const suggestionsForGitLab = (body: string, above: number): string =>
  body.replace(SUGGESTED, (block: string, fence: string) => block.replace(`${fence}suggestion`, `${fence}suggestion:-${above}+0`))

export function aboutLines(at: Pick<LineComment, "path" | "line" | "startLine">, prUrl: string, headSha: string): string {
  const start = at.startLine ?? at.line
  const page = pageOf({ prUrl, headSha, path: at.path, line: { side: "new", line: start, other: 0 } })
  return `About ${lineName({ ...at, side: "new" })}, outside this diff:\n${page}${at.line > start ? `-${codeHostOf(prUrl).kind === "gitlab" ? "" : "L"}${at.line}` : ""}`
}
