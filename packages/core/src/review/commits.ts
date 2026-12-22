import type { PRCommit } from "../ports.ts"

/** Agents explain themselves here. When there is too much, every commit keeps an equal share. */
export function commitText(commits: PRCommit[], budget: number): string {
  let left = budget
  const parts = new Map<PRCommit, string>()
  const byLength = [...commits].sort((a, b) => a.message.length - b.message.length)
  byLength.forEach((c, i) => {
    const share = Math.floor(left / (byLength.length - i))
    const part = c.message.trim().length > share ? `${c.message.trim().slice(0, share)}\n[... truncated ...]` : c.message.trim()
    parts.set(c, part)
    left -= part.length
  })
  return commits.map((c) => `commit ${c.sha.slice(0, 7)}\n${parts.get(c)}`).join("\n\n") || "(they could not be read)"
}
