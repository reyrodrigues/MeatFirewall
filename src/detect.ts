/** Split a shell command on unquoted `;`, `&&`, `||`, `|` and newlines. */
export function shellSegments(text: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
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

/**
 * Detect a real `gh pr create` invocation in a shell command. Chained commands
 * count (`cd repo && gh pr create …`); mentions do not (heredoc bodies, echo,
 * quoted strings), so writing docs or tests about it is ignored.
 */
export function isPRCreateCommand(command: string): boolean {
  const withoutHeredocs = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "<<$2$3")
  return shellSegments(withoutHeredocs).some((seg) =>
    /^[\s({]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:command\s+|exec\s+)?gh\s+pr\s+create\b/.test(seg),
  )
}

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g

/** Pull the first GitHub PR URL out of command output. */
export function extractPRUrl(text: string): string | undefined {
  const match = text.match(PR_URL_RE)
  return match?.[0]
}

export function parsePRUrl(url: string): { owner: string; repo: string; number: number } | undefined {
  const m = url.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/)
  if (!m) return undefined
  return { owner: m[1], repo: m[2], number: Number(m[3]) }
}

export function prId(owner: string, repo: string, number: number): string {
  return `${owner}-${repo}-${number}`
}

/** Best-effort text extraction from a tool result of unknown shape. */
export function resultText(result: unknown): string {
  if (typeof result === "string") return result
  if (result == null) return ""
  if (typeof result === "object") {
    const r = result as Record<string, unknown>
    if (typeof r.stdout === "string") return r.stdout + (typeof r.stderr === "string" ? "\n" + r.stderr : "")
    if (typeof r.output === "string") return r.output
    if (typeof r.content === "string") return r.content
    if (Array.isArray(r.content)) {
      return r.content
        .map((part) => (typeof part === "string" ? part : typeof (part as any)?.text === "string" ? (part as any).text : ""))
        .join("\n")
    }
    try {
      return JSON.stringify(result)
    } catch {
      return ""
    }
  }
  return String(result)
}