import path from "node:path"

/** Split a shell command on unquoted `;`, `&&`, `||`, `|` and newlines. */
export function shellSegments(text: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ""
    if (quote) {
      if (ch === "\\" && quote === '"') {
        current += ch + (text[i + 1] ?? "")
        i++
      } else {
        if (ch === quote) quote = null
        current += ch
      }
      continue
    }
    if (ch === "\\") {
      current += ch + (text[i + 1] ?? "")
      i++
    } else if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === "\n" || ch === ";" || ch === "|" || (ch === "&" && text[i + 1] === "&")) {
      segments.push(current)
      current = ""
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i++
    } else {
      current += ch
    }
  }
  segments.push(current)
  return segments
}

/** Shell words of one segment: whitespace-separated outside quotes, quotes removed. */
export function shellWords(segment: string): string[] {
  const words: string[] = []
  let current = ""
  let quote: string | null = null
  let has = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] ?? ""
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) current += segment[++i] ?? ""
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      has = true
    } else if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i] ?? ""
      has = true
    } else if (/\s/.test(ch)) {
      if (has || current) words.push(current)
      current = ""
      has = false
    } else {
      current += ch
      has = true
    }
  }
  if (has || current) words.push(current)
  return words
}

/**
 * Shell segments that plausibly modify files. A command is split on `;`, `&&`,
 * `||`, `|` and newlines; only segments that write are kept.
 */
const MUTATING_SEGMENT =
  /^(?:sudo\s+)?(?:sed\s+(?:-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|mv|cp|rm|touch|truncate|tee|patch|ln|git\s+(?:mv|rm|checkout|restore|apply|am|cherry-pick|revert|stash\s+pop))\b/
// `>`/`>>` to a real target; not `2>`, `&>`, `=>`, `->`, `>=` or /dev/null.
const WRITE_REDIRECT = /(?:^|[\s)])(?<![0-9&=<>-])>{1,2}(?!=)\s*(?!\/dev\/null|&)([^\s&|;)]+)/
const MAX_HEREDOCS = 20

/**
 * Strips heredoc bodies in linear time. Bounds the number of heredocs scanned and
 * remembers unclosed tags so hostile commands with thousands of unclosed `<<EOF`
 * openings finish in milliseconds instead of backtracking quadratically.
 */
export function stripHeredocs(command: string, onBody?: (body: string) => string): string {
  if (!command.includes("<<")) return command
  let out = ""
  let pos = 0
  let count = 0
  const unclosed = new Set<string>()

  while (pos < command.length && count < MAX_HEREDOCS) {
    const start = command.indexOf("<<", pos)
    if (start < 0) break
    // Skip `<<<` here-strings.
    if (command[start + 2] === "<") {
      out += command.slice(pos, start + 3)
      pos = start + 3
      continue
    }
    let i = start + 2
    if (command[i] === "-") i++
    while (i < command.length && (command[i] === " " || command[i] === "\t")) i++
    const quote = command[i] === "'" || command[i] === '"' ? command[i] : ""
    if (quote) i++
    const tagStart = i
    while (i < command.length && /\w/.test(command[i]!)) i++
    const tag = command.slice(tagStart, i)
    if (!tag || (quote && command[i] !== quote)) {
      out += command.slice(pos, start + 2)
      pos = start + 2
      continue
    }
    if (quote) i++
    const nl = command.indexOf("\n", i)
    if (nl < 0) break
    const rest = command.slice(i, nl)
    count++
    if (unclosed.has(tag)) {
      out += command.slice(pos, nl + 1)
      pos = nl + 1
      continue
    }
    // Scan line-by-line for the closing tag.
    let lineStart = nl + 1
    let foundEnd = -1
    let bodyEnd = -1
    while (lineStart < command.length) {
      const nextNl = command.indexOf("\n", lineStart)
      const lineEnd = nextNl < 0 ? command.length : nextNl
      let t = lineStart
      while (t < lineEnd && (command[t] === " " || command[t] === "\t" || command[t] === "\r")) t++
      if (command.startsWith(tag, t)) {
        const afterTag = t + tag.length
        if (afterTag === lineEnd || /\s/.test(command[afterTag]!)) {
          bodyEnd = lineStart - 1
          foundEnd = afterTag
          break
        }
      }
      if (nextNl < 0) break
      lineStart = nextNl + 1
    }
    if (foundEnd < 0) {
      unclosed.add(tag)
      out += command.slice(pos, nl + 1)
      pos = nl + 1
      continue
    }
    const body = command.slice(nl + 1, bodyEnd)
    const suffix = onBody ? onBody(body) : ""
    out += command.slice(pos, start) + `<<${tag}${rest}${suffix}`
    pos = foundEnd
  }
  out += command.slice(pos)
  return out
}

const FORMATTER = /\b(?:prettier|eslint|biome|ruff|black|gofmt|rustfmt)\b.*(?:--write|--fix|\s-w\b|\sformat\b)/

const INTERPRETER = /^(?:python3?|node|bun|deno|ruby|perl)$/
/** Calls that write files from inside a script. */
const SCRIPT_WRITE =
  /open\([^)]*['"][wax]b?\+?['"]|\.write_text\(|\.write_bytes\(|writeFileSync|writeFile\(|fs\.write|File\.write|\bunlink(Sync)?\(|os\.remove\(|shutil\.(move|copy|rmtree)|\.rename\(|renameSync/
/** String literals that look like file paths (have an extension). */
const PATH_LITERAL = /(['"])((?:\.{0,2}\/)?[^'"\s$`{}]*[A-Za-z0-9_)\]-]\.[A-Za-z0-9]{1,8})\1/g

/** Files an inline script writes: path-like literals, only when the script contains a write call. */
function scriptTargets(script: string): string[] {
  if (!SCRIPT_WRITE.test(script)) return []
  return [...new Set([...script.matchAll(PATH_LITERAL)].map((m) => m[2]).filter((s): s is string => Boolean(s)))]
}

/**
 * The writing parts of a shell command, and the paths they write.
 * - `cd` is tracked across the chain, so `cd pkg && git mv src/a src/b` yields `pkg/src/a`, `pkg/src/b`.
 * - Explicit writers (sed -i, mv, cp, rm, git mv/rm/checkout, formatters…): every non-flag argument.
 * - Redirects: only the redirect target.
 * Paths stay relative to the session's working directory when the command is relative.
 */
export function mutatingSegments(command: string): { segments: string[]; targets: string[]; scripts: string[] } {
  const segments: string[] = []
  const targets: string[] = []
  const scripts: string[] = []
  let cdDir: string | undefined
  const resolve = (p: string) => (path.isAbsolute(p) || !cdDir ? p : path.join(cdDir, p))
  const bodies: string[] = []
  const text = stripHeredocs(command, (body) => {
    bodies.push(body)
    return ` __HEREDOC_${bodies.length - 1}__`
  })
  for (const raw of shellSegments(text)) {
    const seg = raw.trim().replace(/^[({]+\s*/, "")
    if (!seg) continue
    const words = shellWords(seg)
    const exe = path.basename(words[0] ?? "")
    if (INTERPRETER.test(exe)) {
      const inline: string[] = []
      const heredoc = seg.match(/__HEREDOC_(\d+)__/)
      if (heredoc) inline.push(bodies[Number(heredoc[1])] ?? "")
      const flag = words.findIndex((w) => w === "-c" || w === "-e")
      const flagArg = flag >= 0 ? words[flag + 1] : undefined
      if (flagArg) inline.push(flagArg)
      for (const script of inline) {
        const hits = scriptTargets(script)
        if (!hits.length) continue
        segments.push(seg.replace(/\s*__HEREDOC_\d+__/, ""))
        scripts.push(script)
        targets.push(...hits.map(resolve))
      }
      continue
    }
    if (words[0] === "cd") {
      const targetDir = words[1]
      if (targetDir && targetDir !== "-") {
        cdDir = resolve(targetDir.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
      }
      continue
    }
    if (MUTATING_SEGMENT.test(seg) || FORMATTER.test(seg)) {
      segments.push(seg)
      for (const w of words.slice(1)) {
        if (!w || w.startsWith("-") || w.includes("\n")) continue
        targets.push(resolve(w))
      }
      continue
    }
    const redirects = [...seg.matchAll(new RegExp(WRITE_REDIRECT.source, "g"))]
      .map((m) => (m[1] ?? "").replace(/^['"]|['"]$/g, ""))
      .filter(Boolean)
    if (redirects.length) {
      segments.push(seg)
      targets.push(...redirects.map(resolve))
    }
  }
  return { segments, targets, scripts }
}
