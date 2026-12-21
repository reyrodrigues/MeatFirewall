/** Where the plugin's step numbers point: the k-th hunk, or the k-th chunk of a large file. */
import { isLargeFile, type PRFile } from "@meatfirewall/shared"
import type { DiffTools } from "../ports.ts"

/** For each step, its [from, to) line ranges in the file's diff text. */
export function stepRanges(tools: Pick<DiffTools, "chunkDiff">, file: PRFile, diff: string | undefined): [number, number][][] {
  if (!diff) return []
  if (isLargeFile(file)) return tools.chunkDiff(diff).chunks.map((c) => c.ranges)
  const lines = diff.replace(/\n$/, "").split("\n")
  const starts = lines.flatMap((l, i) => (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(l) ? [i] : []))
  return starts.map((start, i) => [[start, starts[i + 1] ?? lines.length]])
}
