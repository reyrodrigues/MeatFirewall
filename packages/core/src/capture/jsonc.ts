/**
 * Just enough JSON/JSONC to edit someone's config in place: a parser that keeps offsets,
 * and two edits (remove an element, append one) that leave every other byte alone.
 */

export interface Node {
  type: "object" | "array" | "string" | "other"
  start: number
  end: number
  value: unknown
  /** Array elements, or object members. */
  items: Item[]
}
export interface Item {
  key?: string
  /** For a member, where its key starts. */
  start: number
  node: Node
}

export class ParseError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`${message} (line ${line})`)
  }
}

export function parse(text: string, opts: { comments?: boolean } = {}): Node {
  let i = 0
  let depth = 0
  const fail = (message: string): never => {
    throw new ParseError(message, text.slice(0, i).split("\n").length)
  }
  const skip = () => {
    for (;;) {
      const ch = text[i]
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || (i === 0 && ch === "\uFEFF")) i++
      else if (opts.comments && text.startsWith("//", i)) {
        const end = text.indexOf("\n", i)
        i = end < 0 ? text.length : end
      } else if (opts.comments && text.startsWith("/*", i)) {
        const end = text.indexOf("*/", i + 2)
        if (end < 0) fail("Unterminated comment")
        i = end + 2
      } else return
    }
  }
  const string = (): string => {
    const start = i
    i++
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1
    if (i >= text.length) fail("Unterminated string")
    i++
    try {
      return JSON.parse(text.slice(start, i)) as string
    } catch {
      return fail("Invalid string")
    }
  }
  const value = (): Node => {
    skip()
    const start = i
    const ch = text[i]
    if (ch === "{" || ch === "[") {
      const object = ch === "{"
      const close = object ? "}" : "]"
      const items: Item[] = []
      if (++depth > 200) fail("Nested too deeply")
      i++
      for (;;) {
        skip()
        if (text[i] === close) break
        const itemStart = i
        let key: string | undefined
        if (object) {
          if (text[i] !== '"') fail("Expected a property name")
          key = string()
          skip()
          if (text[i] !== ":") fail("Expected ':'")
          i++
        }
        const node = value()
        items.push({ key, start: object ? itemStart : node.start, node })
        skip()
        if (text[i] === ",") {
          i++
          skip()
          if (text[i] === close && !opts.comments) fail("Trailing comma")
        } else if (text[i] !== close) fail(`Expected ',' or '${close}'`)
      }
      i++
      depth--
      const result = object ? Object.fromEntries(items.map((m) => [m.key!, m.node.value])) : items.map((m) => m.node.value)
      return { type: object ? "object" : "array", start, end: i, value: result, items }
    }
    if (ch === '"') {
      const s = string()
      return { type: "string", start, end: i, value: s, items: [] }
    }
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64))
    if (!m) fail("Unexpected content")
    i += m![0].length
    return { type: "other", start, end: i, value: JSON.parse(m![0]), items: [] }
  }
  const root = value()
  skip()
  if (i < text.length) fail("Unexpected content after the value")
  return root
}

/** The last member wins, as in JSON.parse. */
export const member = (node: Node | undefined, key: string): Item | undefined =>
  node?.type === "object" ? node.items.findLast((m) => m.key === key) : undefined

const lineStart = (text: string, at: number) => text.lastIndexOf("\n", at - 1) + 1
const indentAt = (text: string, at: number) => /^[ \t]*/.exec(text.slice(lineStart(text, at)))![0]
const indentUnit = (text: string) => /^([ \t]+)\S/m.exec(text)?.[1] ?? "  "
const eol = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n")

/** Index after any blanks and comments that stay on the same line. */
function sameLine(text: string, at: number): number {
  let i = at
  for (;;) {
    if (text[i] === " " || text[i] === "\t" || text[i] === "\r") i++
    else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i)
      return end < 0 ? text.length : end
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2)
      if (end < 0 || text.slice(i, end).includes("\n")) return i
      i = end + 2
    } else return i
  }
}

/** Offset of the first comma between two offsets that is not inside a comment. */
function commaBetween(text: string, from: number, to: number): number {
  for (let i = from; i < to; i++) {
    if (text[i] === ",") return i
    if (text.startsWith("//", i)) i = Math.max(i, text.indexOf("\n", i))
    else if (text.startsWith("/*", i)) i = text.indexOf("*/", i + 2) + 1
  }
  return -1
}

export function removeItem(text: string, container: Node, index: number): string {
  const item = container.items[index]!
  let start = item.start
  let end = item.node.end
  const after = sameLine(text, end)
  const trailingComma = text[after] === ","
  if (trailingComma) end = after + 1

  const ls = lineStart(text, start)
  let rest = end
  while (text[rest] === " " || text[rest] === "\t" || text[rest] === "\r") rest++
  if (text.slice(ls, start).trim() === "" && (text[rest] === "\n" || rest === text.length)) {
    start = ls
    end = Math.min(rest + 1, text.length)
  } else if (trailingComma) {
    while (text[end] === " ") end++
  } else {
    while (start > 0 && text[start - 1] === " ") start--
  }
  let out = text.slice(0, start) + text.slice(end)
  const delta = end - start

  // If the trailing/separating comma sat on a later line (e.g. after a newline or comment), remove it too.
  let removedAfterComma = trailingComma
  if (!trailingComma) {
    const nextBound = index + 1 < container.items.length ? container.items[index + 1]!.start : container.end - 1
    const laterComma = commaBetween(text, item.node.end, nextBound)
    if (laterComma >= end) {
      const at = laterComma - delta
      out = out.slice(0, at) + out.slice(at + 1)
      removedAfterComma = true
    }
  }

  // The last element also takes the comma before it.
  if (!removedAfterComma && index > 0 && index === container.items.length - 1) {
    const comma = commaBetween(text, container.items[index - 1]!.node.end, item.start)
    if (comma >= 0) out = out.slice(0, comma) + out.slice(comma + 1)
  }
  if (container.items.length === 1) {
    const close = container.end - 1 - (text.length - out.length)
    if (out.slice(container.start + 1, close).trim() === "") out = out.slice(0, container.start + 1) + out.slice(close)
  }
  return out
}

/** Appends `value` to an array, or `key: value` to an object. */
export function appendItem(text: string, container: Node, value: unknown, key?: string): string {
  const unit = indentUnit(text)
  const nl = eol(text)
  const inline = container.items.length > 0 && !text.slice(container.start, container.end).includes("\n")
  const last = container.items.at(-1)
  const base = indentAt(text, container.start)
  const indent = last && !inline ? indentAt(text, last.start) : base + unit
  const body = inline
    ? JSON.stringify(value)
    : JSON.stringify(value, null, unit)
        .split("\n")
        .join(nl + indent)
  const entry = key === undefined ? body : `${JSON.stringify(key)}: ${body}`

  if (!last) {
    const close = container.end - 1
    const inner = text.slice(container.start + 1, close)
    const before = inner.trim() === "" ? text.slice(0, container.start + 1) : text.slice(0, close).replace(/[ \t\r\n]*$/, "")
    return before + nl + indent + entry + nl + base + text.slice(close)
  }
  const after = sameLine(text, last.node.end)
  const trailing = text[after] === ","
  const afterComma = trailing ? after + 1 : last.node.end
  const head = text.slice(0, last.node.end) + (trailing ? text.slice(last.node.end, afterComma) : ",")
  if (inline) return head + " " + entry + text.slice(afterComma)
  // A comment after the last element stays on its line.
  const lineRest = sameLine(text, afterComma)
  const cut = text[lineRest] === "\n" || lineRest === text.length ? lineRest - (text[lineRest - 1] === "\r" ? 1 : 0) : afterComma
  return head + text.slice(afterComma, cut) + nl + indent + entry + text.slice(cut)
}
