/** Builds real unified diffs for the mock data. */

/** `lines` start with " ", "+" or "-". */
export interface Hunk {
  oldStart: number
  section?: string
  lines: string[]
}

export interface Counts {
  additions: number
  deletions: number
}

export function countLines(diff: string): Counts {
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (inHunk && line.startsWith("+")) additions++
    else if (inHunk && line.startsWith("-")) deletions++
  }
  return { additions, deletions }
}

export function hunkHeader(h: Hunk, newStart: number): string {
  const olds = h.lines.filter((l) => l[0] !== "+").length
  const news = h.lines.filter((l) => l[0] !== "-").length
  return `@@ -${h.oldStart},${olds} +${newStart},${news} @@${h.section ? ` ${h.section}` : ""}`
}

export function unifiedDiff(path: string, hunks: Hunk[], opts: { added?: boolean; previousPath?: string } = {}): string {
  const from = opts.previousPath ?? path
  const out = [`diff --git a/${from} b/${path}`]
  if (opts.added) out.push("new file mode 100644")
  out.push(`--- ${opts.added ? "/dev/null" : `a/${from}`}`, `+++ b/${path}`)
  let offset = 0
  for (const h of hunks) {
    out.push(hunkHeader(h, opts.added ? 1 : h.oldStart + offset), ...h.lines)
    offset += h.lines.filter((l) => l[0] === "+").length - h.lines.filter((l) => l[0] === "-").length
  }
  return out.join("\n")
}

export const renameDiff = (from: string, to: string): string =>
  [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`].join("\n")

/** Plausible filler with an exact number of added and removed lines. */
export function fillerHunk(oldStart: number, name: string, additions: number, deletions: number): Hunk {
  const lines = [` export function ${name}(input: ReviewInput) {`, `   const started = input.clock.now()`]
  for (let i = 0; i < deletions; i++) lines.push(`-  const ${name}Old${i} = input.files.filter((f) => f.index === ${i})`)
  for (let i = 0; i < additions; i++) lines.push(`+  const ${name}Row${i} = pickRow(input.files, ${i})`)
  lines.push(`   return { started }`, ` }`)
  return { oldStart, section: `export function ${name}(input: ReviewInput)`, lines }
}

/** Inclusive [from, to] diff line indexes of each hunk, header included. */
export function hunkRows(diff: string): [number, number][] {
  const lines = diff.split("\n")
  const starts = lines.flatMap((l, i) => (l.startsWith("@@") ? [i] : []))
  return starts.map((s, i) => [s, (starts[i + 1] ?? lines.length) - 1])
}

/** Inclusive rows from the first line containing `from` to the next one containing `to`. */
export function rowsBetween(diff: string, from: string, to = from): [number, number] {
  const lines = diff.split("\n")
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a < 0 || b < 0) throw new Error(`Mock data: no rows from "${from}" to "${to}"`)
  return [a, b]
}

/** FNV-1a: stable, synchronous, good enough to tell two mock diffs apart. */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16).padStart(8, "0")
}
