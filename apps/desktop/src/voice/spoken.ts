/** Spoken words to the same instructions the chat takes, and the names to listen out for. */
import type { ReviewMove } from "@meatfirewall/shared"
import { parseCommand } from "../app/moves.ts"

const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"]
const OPEN = /^(?:open|go to|show(?: me)?|take me to|jump to|switch to) (?:the )?(?:file )?(.+?)(?: file)?$/

/** `src/AuthGuard.test.tsx` is said "auth guard test". */
export function spokenName(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/(.)\.[^.]+$/, "$1")
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[^A-Za-z\d]+/g, " ").trim().toLowerCase()
}
/** What the recogniser writes for "chunk" and "pause". Only where nothing else would make sense. */
const LIKE_CHUNK = "(?:junk|song|trunk|chunks|chung|chang|change|chump|hunk|shrunk|jump)"
const HEARD: [RegExp, string][] = [
  [new RegExp(`\\b(next|previous|this|current) ${LIKE_CHUNK}$`), "$1 chunk"],
  [new RegExp(`^((?:go to |open |show me )?)${LIKE_CHUNK} ((?:number )?(?:\\d+|${NUMBERS.join("|")}))$`), "$1chunk $2"],
  [/^(?:cause|paws|pores)$/, "pause"],
]
const squash = (s: string) => s.toLowerCase().replace(/[^a-z\d]/g, "")

export function parseSpoken(text: string, files: readonly { path: string }[]): ReviewMove | null {
  let plain = text.toLowerCase().replace(/[,;:!?]|\.(?=\s|$)/g, " ").replace(/\s+/g, " ").trim()
  for (const [heard, meant] of HEARD) plain = plain.replace(heard, meant)
  plain = plain.replace(/\bchunk (?:number )?([a-z]+)$/, (all, word: string) => (NUMBERS.includes(word) ? `chunk ${NUMBERS.indexOf(word)}` : all))
  const move = parseCommand(plain, files)
  if (move) return move
  const wanted = squash(OPEN.exec(plain)?.[1] ?? "")
  if (!wanted) return null
  // "auth guard dot tsx" is as good as "auth guard".
  const said = [wanted, wanted.replace(/dot[a-z]{1,4}$/, "")]
  const matches = files.filter((f) => said.includes(squash(spokenName(f.path))) || said[0] === squash(f.path.slice(f.path.lastIndexOf("/") + 1)))
  return matches.length === 1 ? { action: "open_file", path: matches[0]!.path } : null
}

export const isSend = (text: string) => /^send(?: it| that| this)?[.!]?$/i.test(text.trim())

export const spokenNames = (files: readonly { path: string }[]) => [...new Set(files.map((f) => spokenName(f.path)).filter((n) => n.length > 2))].slice(0, 200)
