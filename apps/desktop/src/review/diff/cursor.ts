/** The line cursor in the diff: where a move leads. The keys themselves are in app/letterKeys.ts. */
import type { DiffLine } from "@meatfirewall/shared"
import type { DiffDisplayRow } from "./parseDiff"

export type DiffMove =
  | { to: "lines"; by: number }
  /** Half a screen at a time. */
  | { to: "half"; by: number }
  | { to: "sideways"; by: number }
  /** The start of the next or previous run of changed lines. */
  | { to: "change"; by: 1 | -1 }
  | { to: "start" }
  | { to: "end" }
  /** By the number shown for the new side of the file. */
  | { to: "line"; line: number }

export interface DiffMover {
  move(move: DiffMove): void
  /** Starts selecting whole lines from the cursor on, or stops. */
  select(on?: boolean): void
  /** The line of the cursor, or the first line in view that has a number. */
  line(): DiffLine | undefined
  /** Shows more of the file around the part of the diff the cursor is in. */
  more(): void
  /** Starts a comment on the selected lines, on the line of the cursor, or on the first line in view. */
  comment(): void
}

/** A comment on a line, as the diff marks it. */
export interface DiffPin {
  key: string
  /** The number it also has in the sidebar. None while it is being written. */
  n?: number
  /** Someone else's, or already posted: not to be changed here. */
  fixed: boolean
  active: boolean
  label: string
}

export interface DiffComments {
  /** The lines of the file's diff, by row. Others take a comment too, which is posted on the nearest of these. */
  lines: ReadonlyMap<number, DiffLine>
  pins: ReadonlyMap<number, DiffPin>
  /** Rows of the comment that is open, where it is about several lines. */
  noted?: ReadonlySet<number>
  /** With all of the lines that are selected, or one. */
  onComment(lines: readonly DiffLine[]): void
  onOpen(key: string): void
}

const changed = (row: DiffDisplayRow | undefined) => row?.kind === "add" || row?.kind === "del"

/** The row a move leads to, from row `from`. Stays where it is when there is nothing further. */
export function moveFrom(rows: readonly DiffDisplayRow[], from: number, move: DiffMove, halfScreen: number): number {
  const last = rows.length - 1
  const within = (i: number) => Math.max(0, Math.min(last, i))
  switch (move.to) {
    case "lines":
      return within(from + move.by)
    case "half":
      return within(from + move.by * halfScreen)
    case "start":
      return 0
    case "end":
      return within(last)
    case "change":
      for (let i = from + move.by; i >= 0 && i <= last; i += move.by) if (changed(rows[i]) && !changed(rows[i - 1])) return i
      return from
    case "line": {
      // A diff leaves lines out: the first one shown from there on.
      const at = rows.findIndex((r) => r.newLine != null && r.newLine >= move.line)
      return at < 0 ? within(last) : at
    }
    case "sideways":
      return from
  }
}
