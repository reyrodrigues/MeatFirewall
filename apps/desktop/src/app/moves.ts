/** Instructions typed in the chat, and where they lead. Moving never records a verdict or marks anything reviewed. */
import type { FileRow, ReviewMove } from "@meatfirewall/shared"

/** The next file without a fresh verdict, after `path` in review order, then from the top. */
export function nextUndecided(files: readonly FileRow[], order: readonly string[], path: string): string | null {
  const at = order.indexOf(path)
  const rotated = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))]
  const byPath = new Map(files.map((f) => [f.path, f]))
  return (
    rotated.find((p) => {
      const f = byPath.get(p)
      return p !== path && f && !f.lowTouch && !f.pureRename && (!f.verdict || f.verdictStale)
    }) ?? null
  )
}

/** The next file autopilot leaves to the person (low touch, a pure rename, no diff) that is not reviewed yet. Not one the model found nothing in. */
export function nextUnwalked(files: readonly FileRow[], order: readonly string[], path: string): string | null {
  const all = [...order, ...files.map((f) => f.path).filter((p) => !order.includes(p))]
  const at = all.indexOf(path)
  const byPath = new Map(files.map((f) => [f.path, f]))
  return (
    [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find((p) => {
      const f = byPath.get(p)
      return f && !f.skipped && (f.lowTouch || f.pureRename || !f.hasDiff) && ((!f.reviewed && !f.verdict) || f.verdictStale)
    }) ?? null
  )
}

const LEAD = /^(?:(?:ok|okay|please|now|and|let's|lets|let us|can you|could you|can we|i want to|just)[, ]+)+/
const GO = "(?:(?:go|move|jump|skip|take me|bring me)(?: on)?(?: to)?|open|show(?: me)?|switch to)"
const PATTERNS: [RegExp, ReviewMove["action"]][] = [
  [/^skip(?: (?:it|this|this one|(?:this |the |the current |current )?file))?$/, "next_file"],
  [/^skip (?:this |the |the current |current )?chunk$/, "next"],
  [new RegExp(`^(?:${GO} )?(?:the )?next(?: one)?$|^(?:move|moving) (?:on|along)$`), "next"],
  [new RegExp(`^(?:${GO} )?(?:the )?next file$`), "next_file"],
  [new RegExp(`^(?:${GO} )?(?:the )?prev(?:ious)? file$`), "previous_file"],
  [new RegExp(`^(?:${GO} )?(?:the )?next chunk$`), "next_chunk"],
  [new RegExp(`^(?:${GO} )?(?:the )?prev(?:ious)? chunk$`), "previous_chunk"],
  [new RegExp(`^(?:${GO} )?(?:the )?next step$`), "next_step"],
  [new RegExp(`^(?:${GO} )?(?:the )?prev(?:ious)? step$`), "previous_step"],
  [/^(?:go )?back$/, "back"],
  [/^(?:play|resume|start)(?: (?:the )?autopilot)?$/, "play"],
  [/^pause(?: (?:the )?autopilot)?$|^stop (?:the )?autopilot$/, "pause"],
]

/** The changed file a person means by `name`, when only one fits. */
export function fileNamed(files: readonly { path: string }[], name: string): string | null {
  const want = name.toLowerCase()
  const exact = files.filter((f) => f.path.toLowerCase() === want)
  const matches = exact.length ? exact : files.filter((f) => f.path.toLowerCase().endsWith(`/${want}`))
  return matches.length === 1 ? matches[0]!.path : null
}

/** Only a message that is nothing but an instruction. Anything else is for the model. */
export function parseCommand(text: string, files: readonly { path: string }[]): ReviewMove | null {
  const plain = text
    .trim()
    .toLowerCase()
    .replace(/\u2019/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
    .replace(/,? (?:please|thanks)$/, "")
    .replace(LEAD, "")
  for (const [pattern, action] of PATTERNS) if (pattern.test(plain)) return { action }
  const chunk = new RegExp(`^(?:${GO} )?chunk #?(\\d{1,4})$`).exec(plain)
  if (chunk) return { action: "open_chunk", chunkIndex: Number(chunk[1]) - 1 }
  const named = new RegExp(`^${GO} (?:the file )?[\`"']?([^\\s\`"']+)[\`"']?$`).exec(plain)
  const path = named && fileNamed(files, named[1]!)
  return path ? { action: "open_file", path } : null
}

export interface Place {
  path: string
  chunk?: number
}
export interface MoveContext {
  files: readonly FileRow[]
  order: readonly string[]
  path: string
  /** Undefined when the file is not reviewed in chunks. */
  chunk: number | undefined
  chunkCount: number
  /** Where the reviewer was before the last move. */
  previous: Place | null
}

/** Where a move leads, or why it leads nowhere. */
export function destination(move: ReviewMove, c: MoveContext): Place | string {
  const nextFile = () => {
    const next = nextUndecided(c.files, c.order, c.path)
    return next ? { path: next } : "No other file needs review."
  }
  const chunkAt = (index: number, outside: string) =>
    c.chunk === undefined
      ? "This file is not split into chunks."
      : !c.chunkCount
        ? "The chunks are still loading."
        : index < 0 || index >= c.chunkCount
          ? outside
          : { path: c.path, chunk: index }
  const at = c.chunk ?? 0
  switch (move.action) {
    case "next":
      return c.chunk !== undefined && at + 1 < c.chunkCount ? { path: c.path, chunk: at + 1 } : nextFile()
    case "next_file":
      return nextFile()
    case "previous_file": {
      const walk = c.order.filter((p) => p === c.path || c.files.some((f) => f.path === p && !f.lowTouch && !f.pureRename))
      const before = walk[walk.indexOf(c.path) - 1]
      return before ? { path: before } : "There is no file before this one."
    }
    case "open_file":
      return c.files.some((f) => f.path === move.path) ? { path: move.path! } : "That file is not part of this pull request."
    case "next_chunk":
      return chunkAt(at + 1, "This is the last chunk. Say \u201cnext file\u201d to go on.")
    case "previous_chunk":
      return chunkAt(at - 1, "This is the first chunk.")
    case "open_chunk":
      return chunkAt(move.chunkIndex ?? -1, `This file has ${c.chunkCount} chunks.`)
    case "back":
      return c.previous && c.files.some((f) => f.path === c.previous!.path) ? c.previous : "There is nowhere to go back to."
    default:
      return "Nothing to open."
  }
}
