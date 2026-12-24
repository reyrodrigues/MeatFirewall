/** Identifies each chunk of a large file by what is in it, so progress can follow the code. */
import { createHash } from "node:crypto"
import type { DiffChunk } from "@meatfirewall/shared"

/**
 * One key per chunk, in chunk order. Line numbers in hunk headers are left out, so an edit higher up
 * the file does not change the chunks below it. Identical chunks are told apart by their order.
 */
export function chunkKeys(diff: string, chunks: readonly DiffChunk[]): string[] {
  const lines = diff.split("\n")
  const seen = new Map<string, number>()
  return chunks.map((chunk) => {
    const content = chunk.ranges
      .flatMap(([from, to]) => lines.slice(from, to))
      .map((l) => l.replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/, "@@"))
      .join("\n")
    const hash = createHash("sha1").update(content).digest("hex").slice(0, 16)
    const n = seen.get(hash) ?? 0
    seen.set(hash, n + 1)
    return n ? `${hash}#${n}` : hash
  })
}
