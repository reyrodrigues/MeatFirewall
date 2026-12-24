/** ```suggestion blocks: code that the host offers to put in place of the lines a comment is on. */
export const SUGGESTION = "suggestion"

const runs = (text: string) => Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))

/** A block holding the code as it is, to be changed. `select` is where the code is within `text`. */
export function suggestionBlock(code: string): { text: string; select: [number, number] } {
  // The fence has to be longer than any in the code.
  const fence = "`".repeat(Math.max(3, runs(code) + 1))
  const open = `${fence}${SUGGESTION}\n`
  return { text: `${open}${code}\n${fence}`, select: [open.length, open.length + code.length] }
}

/** Whether the caret is within a block of code, where Enter starts a new line. */
export function inCode(text: string, caret: number): boolean {
  const lines = text.slice(0, caret).split("\n")
  const whole = text.split("\n")
  let fence = ""
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(whole[i]!)
    if (!m) continue
    if (!fence) fence = m[1]!
    else if (m[1]![0] === fence[0] && m[1]!.length >= fence.length && !m[2]!.trim()) fence = ""
  }
  return fence !== ""
}
