/**
 * Finds secrets in text about to be published and replaces them. Over-redacting costs a
 * few words of context; missing one publishes a credential, so doubtful cases redact.
 */
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"

export interface SecretFinding {
  /** Stable for the same value, so a choice made on the preview still applies when publishing. */
  id: string
  kind: string
  where: string
  /** Masked. Never the secret itself. */
  preview: string
}

export interface SecretSource {
  where: string
  text: string
}

interface Span {
  start: number
  end: number
  kind: string
}

interface Rule {
  kind: string
  re: RegExp
  /** Capture group holding the secret; the whole match when absent. */
  group?: number
  accept?: (value: string, match: RegExpExecArray) => boolean
}

const PLACEHOLDER = /^(?:\[redacted[:\]].*|x{3,}|\*{3,}|•+|\.{3,}|…+|<[^>]*>|\$\{[^}]*\}?|\$[A-Z_][A-Z0-9_]*|%[A-Z_]+%|\{\{.*)$/i
const CODE_WORDS = /^(?:string|number|boolean|object|undefined|null|none|nil|true|false|any|unknown|never|void|required|optional)\b/i
/** `process.env.X`, `config.password`, `getToken()`, `z.string()`: a reference, not a value. */
const EXPRESSION = /^(?:[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+|[A-Za-z_$][\w$.]*\(.*|new\s.*|await\s.*)[;,)\]}]*$/

const plausibleValue = (v: string, quoted: boolean): boolean => {
  if (PLACEHOLDER.test(v)) return false
  if (quoted) return v.length >= 4 && !/^\$\{.*\}$/.test(v)
  if (v.length < 6 || CODE_WORDS.test(v) || EXPRESSION.test(v)) return false
  // A plain word after "token:" is usually prose or an identifier.
  return /[0-9!@#$%^&*+/=~\\-]/.test(v) || v.length >= 16
}

const SECRET_NAME =
  "(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|auth[_-]?key)"

const RULES: Rule[] = [
  {
    kind: "private key",
    re: /-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { kind: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { kind: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { kind: "API key", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g },
  { kind: "API key", re: /(?<![A-Za-z0-9])(?:gsk_|xai-|napi_|hf_|npm_|sbp_|sb_secret_|r8_|csk-|fw_|pk-lf-|tgp_v1_)[A-Za-z0-9_-]{16,}/g },
  { kind: "Stripe key", re: /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{16,})/g },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { kind: "Google OAuth token", re: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { kind: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: "webhook URL", re: /https:\/\/(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\/[A-Za-z0-9_\/-]{10,}/g },
  { kind: "SendGrid key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { kind: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g },
  {
    kind: "connection string",
    re: /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s\/"'`<>:@]{0,100}:[^\s\/"'`<>]{1,200}@[^\s"'`<>]{1,300}/gi,
    accept: (v) => !/:\/\/[^@]*:(?:\$\{|<|\*{3}|\[redacted)/i.test(v),
  },
  // Query-string and ADO-style connection strings.
  {
    kind: "connection string password",
    re: /(?:AccountKey|SharedAccessKey|Password|Pwd)=([^;\s"'&]{4,200})/g,
    group: 1,
    accept: (v) => !PLACEHOLDER.test(v),
  },
  {
    kind: "authorization header",
    re: /\b(?:proxy-authorization|authorization|x-api-key|api-key|x-auth-token|x-goog-api-key)["']?(?:\s*[:=]\s*|\s+(?:value|is)\s+)["']?(?:(?:bearer|basic|token|apikey)\s+)?([A-Za-z0-9._~+\/=-]{8,})/gi,
    group: 1,
    accept: (v) => !EXPRESSION.test(v) && !CODE_WORDS.test(v) && !/^(?:bearer|basic|token|value|is)$/i.test(v),
  },
  {
    kind: "authorization header",
    re: /\bbearer\s+([A-Za-z0-9._~+\/=-]{16,})/gi,
    group: 1,
    accept: (v) => /[0-9._+\/=-]/.test(v) && !EXPRESSION.test(v),
  },
  { kind: "cookie", re: /\b(?:set-cookie|cookie)["']?\s*:\s*["']?([^\r\n"']{8,})/gi, group: 1, accept: (v) => v.includes("=") },
  {
    kind: "command password",
    re: /(?:\s-u|\s--user)[\s=]+["']?[^\s:"']{1,100}:([^\s"']{3,})/g,
    group: 1,
    accept: (v) => !PLACEHOLDER.test(v),
  },
  {
    kind: "command password",
    re: /--(?:password|token|secret|api-key)[\s=]+["']?([^\s"']{4,})/gi,
    group: 1,
    accept: (v) => !PLACEHOLDER.test(v),
  },
  // name = "value"  |  "name": "value"
  {
    kind: "password or secret",
    re: new RegExp(`${SECRET_NAME}[\\w-]{0,30}["'\`]?\\s*(?::=|=>|[:=])\\s*(["'\`])((?:(?!\\1)[^\\r\\n]){1,500})\\1`, "gi"),
    group: 2,
    accept: (v) => plausibleValue(v, true),
  },
  {
    kind: "password or secret",
    re: new RegExp(`${SECRET_NAME}[\\w-]{0,30}["']?\\s*(?::=|=>|[:=])[ \\t]*([^\\s"'\`,;<>(){}\\[\\]][^\\s"'\`,;<>]{0,500})`, "gi"),
    group: 1,
    // `maxTokens = 128000` counts tokens; it is not one.
    accept: (v, m) => plausibleValue(v, false) && !/^[=>]/.test(v) && !(/tokens/i.test(m[0]) && /^[\d_]+$/.test(v)),
  },
  {
    kind: "password or secret",
    re: /\b(?:password|passwd|passphrase)\s+is\s+["'`]?([^\s"'`,;]{4,})/gi,
    group: 1,
    accept: (v) => /[0-9!@#$%^&*]/.test(v),
  },
  // Bare value after a secret word without `:` or `=` (e.g. "2FA secret JBSWY3DPEHPK3PXP", "backup code ...", "signing value is ...").
  {
    kind: "password or secret",
    re: /\b(?:secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|(?:backup|recovery)\s+code|signing\s+value)(?:\s+is)?[ \t]+["'`]?([^\s"'`,;<>(){}\[\]]{8,})["'`]?/gi,
    group: 1,
    accept: (v) =>
      !PLACEHOLDER.test(v) &&
      !CODE_WORDS.test(v) &&
      !EXPRESSION.test(v) &&
      !/^--/.test(v) &&
      !/^https?:\/\//i.test(v) &&
      !/[a-z]+\/[a-z]+/i.test(v) &&
      ((/[0-9]/.test(v) && /[A-Za-z]/.test(v)) ||
        (v.length >= 16 && /[a-z]/.test(v) && /[A-Z]/.test(v) && classTransitions(v) >= 0.35 && entropy(v) >= 3.5)),
  },
  // Lowercase or uppercase base32 next to totp/2fa/otp/secret.
  {
    kind: "base32 secret",
    re: /\b(?:totp|2fa|otp|secret)(?:\s+is)?(?:\s*[:=]\s*|\s+)["'`]?([a-zA-Z2-7]{16,}={0,6})["'`]?/gi,
    group: 1,
    accept: (v) => {
      const bare = v.replace(/=+$/, "").toLowerCase()
      return bare.length >= 16 && /[2-7]/.test(bare) && /[a-z]/.test(bare) && entropy(bare) >= 2.8
    },
  },
  // Base32 / TOTP seeds (uppercase A-Z and 2-7, 16+ chars, with at least one digit and letter).
  {
    kind: "base32 secret",
    re: /\b([A-Z2-7]{16,}={0,6})\b/g,
    group: 1,
    accept: (v) => {
      const bare = v.replace(/=+$/, "")
      return bare.length >= 16 && /[2-7]/.test(bare) && /[A-Z]/.test(bare) && entropy(bare) >= 2.8
    },
  },
  // UUID-shaped tokens / client IDs (excluding the nil UUID).
  {
    kind: "UUID token",
    re: /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi,
    group: 1,
    accept: (v) => !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(v),
  },
  // Dashed hex tokens (e.g. 5f2a9c1e-8b7d4a6f-0c3e2b1d-9a8f7e6c-55aa11bb).
  {
    kind: "hex token",
    re: /\b([0-9a-f]{4,}(?:-[0-9a-f]{4,}){2,})\b/gi,
    group: 1,
    accept: (v) => {
      const bare = v.replace(/-/g, "").toLowerCase()
      return bare.length >= 32 && /[0-9]/.test(bare) && /[a-f]/.test(bare) && entropy(bare) >= 3.0
    },
  },
  // Unlabelled hex tokens (32+ hex chars, mixed digits and hex letters, decent entropy).
  {
    kind: "hex token",
    re: /\b([0-9a-f]{32,})\b/gi,
    group: 1,
    accept: (v) => /[0-9]/.test(v) && /[a-f]/i.test(v) && entropy(v.toLowerCase()) >= 3.0,
  },
]

// ---------------------------------------------------------------- .env content

const ENV_LINE = /^[ \t]*(?:[+-][ \t]?)?(?:export[ \t]+)?([A-Z][A-Z0-9_]{1,80})=("[^"\n]*"|'[^'\n]*'|[^\s#]*)/
const ENV_SECRET_NAME = /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|DSN|SALT|AUTH|COOKIE|PRIVATE|DATABASE_URL|WEBHOOK)/

/** Values of secret-named variables, and of every variable in a block that looks like a .env file. */
function envSpans(text: string): Span[] {
  const lines = text.split("\n")
  const parsed: ({ start: number; end: number; name: string } | undefined)[] = []
  let offset = 0
  for (const line of lines) {
    const m = ENV_LINE.exec(line)
    if (m) {
      const raw = m[2]!
      const quote = raw.startsWith('"') || raw.startsWith("'") ? 1 : 0
      const start = offset + m[0].length - raw.length + quote
      parsed.push({ start, end: start + raw.length - quote * 2, name: m[1]! })
    } else parsed.push(undefined)
    offset += line.length + 1
  }
  const out: Span[] = []
  for (let i = 0; i < parsed.length;) {
    let j = i
    while (j < parsed.length && parsed[j]) j++
    const block = j - i >= 3
    for (let k = i; k < j; k++) {
      const p = parsed[k]!
      const value = text.slice(p.start, p.end)
      if (!value || PLACEHOLDER.test(value)) continue
      if (ENV_SECRET_NAME.test(p.name) ? value.length >= 3 && !EXPRESSION.test(value) : block && value.length >= 6)
        out.push({ start: p.start, end: p.end, kind: ".env value" })
    }
    i = j + 1
  }
  return out
}

// ---------------------------------------------------------------- random-looking strings

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let bits = 0
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length)
  return bits
}

const charClass = (c: string) => (c >= "a" && c <= "z" ? 1 : c >= "A" && c <= "Z" ? 2 : c >= "0" && c <= "9" ? 3 : 0)

function classTransitions(s: string): number {
  if (s.length < 2) return 0
  let changes = 0
  for (let i = 1; i < s.length; i++) if (charClass(s[i]!) !== charClass(s[i - 1]!)) changes++
  return changes / (s.length - 1)
}

/** Words and identifiers change character class rarely; keys do it every other character. */
function looksRandom(s: string): boolean {
  if (s.length < 24 || /^[0-9a-f-]+$/i.test(s) || /^sha(?:1|256|384|512)-/.test(s)) return false
  if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/[0-9]/.test(s)) return false
  return classTransitions(s) >= 0.4 && entropy(s) >= 4
}

// ---------------------------------------------------------------- matching

const MAX_SCAN = 200_000

function ruleSpans(text: string): Span[] {
  const spans: Span[] = []
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = rule.re.exec(text))) {
      if (m[0].length === 0) {
        rule.re.lastIndex++
        continue
      }
      const value = rule.group === undefined ? m[0] : m[rule.group]
      if (value === undefined || (rule.accept && !rule.accept(value, m))) continue
      // The secret is the last occurrence of the group inside the match.
      const start = m.index + (rule.group === undefined ? 0 : m[0].lastIndexOf(value))
      spans.push({ start, end: start + value.length, kind: rule.kind })
    }
  }
  return spans.concat(envSpans(text))
}

function printable(buf: Buffer): string | undefined {
  const s = buf.toString("utf8")
  return /[\u0000-\u0008\u000e-\u001f\ufffd]/.test(s) ? undefined : s
}

/** Skip plain `/`-paths, hex SHAs, UUIDs, and camelCase identifiers before base64-decoding. */
function maybeBase64(raw: string): boolean {
  const trimmed = raw.replace(/=+$/, "")
  if (trimmed.length % 4 === 1) return false
  if (/^[0-9a-f_-]+$/i.test(trimmed) || /^[a-z0-9/_-]+$/.test(trimmed) || /^[A-Z0-9/_-]+$/.test(trimmed)) return false
  if (trimmed.includes("/") && (trimmed.includes("-") || trimmed.includes("_"))) return false
  if (
    trimmed.includes("/") &&
    trimmed
      .split("/")
      .every((seg) => seg.length > 0 && (/^[a-z0-9_-]+$/.test(seg) || /^(?:[a-z]+|[A-Z][a-z]+)(?:[A-Z][a-z0-9]+)*$/.test(seg)))
  )
    return false
  if (!/[+/=_-]/.test(raw) && /^(?:[a-z]+|[A-Z][a-z]+)(?:[A-Z][a-z0-9]+)+$/.test(trimmed)) return false
  return true
}

/** A secret hidden in base64 or gzip+base64 is still a secret. */
function encodedSpans(text: string, depth: number): Span[] {
  const spans: Span[] = []
  for (const m of text.matchAll(/(?:gz:)?[A-Za-z0-9+\/_-]{24,}={0,2}/g)) {
    const gzipped = m[0].startsWith("gz:")
    const raw = gzipped ? m[0].slice(3) : m[0]
    if (!gzipped && !maybeBase64(raw)) continue
    let decoded: string | undefined
    try {
      const buf = Buffer.from(raw, "base64")
      decoded = printable(buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, { maxOutputLength: 1_000_000 }) : buf)
    } catch {
      continue
    }
    if (decoded && allSpans(decoded, depth + 1).length) spans.push({ start: m.index, end: m.index + m[0].length, kind: "encoded secret" })
  }
  return spans
}

function entropySpans(text: string): Span[] {
  const spans: Span[] = []
  for (const m of text.matchAll(/[A-Za-z0-9+_\/=-]{24,}/g)) {
    // Paths are judged one segment at a time, so a long path is not "random".
    const whole = m[0]
    const parts = whole.includes("/") && /[a-z]{3,}\/|\/[a-z]{3,}/.test(whole) ? whole.split("/") : [whole]
    let at = m.index
    for (const part of parts) {
      if (looksRandom(part.replace(/=+$/, ""))) spans.push({ start: at, end: at + part.length, kind: "high-entropy string" })
      at += part.length + 1
    }
  }
  return spans
}

function allSpans(text: string, depth = 0): Span[] {
  const spans = ruleSpans(text).concat(entropySpans(text))
  return depth < 2 ? spans.concat(encodedSpans(text, depth)) : spans
}

/** Overlapping matches become one, so redaction can never leave half a secret behind. */
function merge(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const out: Span[] = []
  for (const s of spans) {
    const last = out.at(-1)
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end)
    else out.push({ ...s })
  }
  return out
}

export const secretId = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16)

function mask(value: string, kind: string): string {
  if (kind === "private key") return "-----BEGIN … PRIVATE KEY----- ••••"
  const scheme = kind === "connection string" ? /^[a-z0-9+.-]+:\/\//i.exec(value)?.[0] : undefined
  if (scheme) return `${scheme}••••`
  return `${value.slice(0, value.length >= 16 ? 4 : 1)}•••• (${value.length} characters)`
}

/**
 * Two passes over every string that will be published: find the secrets, then replace
 * each one everywhere, including places where nothing around it gives it away.
 */
export class Redactor {
  private found = new Map<string, SecretFinding & { value: string }>()
  private scanned = new Map<string, Span[]>()
  private allow: ReadonlySet<string>

  constructor(
    private keep: ReadonlySet<string> = new Set(),
    allow: ReadonlySet<string> = new Set(),
  ) {
    this.allow = allow
  }

  private allowed(value: string): boolean {
    return this.allow.has(value) || this.allow.has(value.toLowerCase())
  }

  scan({ where, text }: SecretSource): void {
    if (!text) return
    const t = text.slice(0, MAX_SCAN)
    let spans = this.scanned.get(t)
    if (!spans) {
      spans = merge(allSpans(t))
      this.scanned.set(t, spans)
    }
    for (const span of spans) {
      const value = t.slice(span.start, span.end)
      if (!this.allowed(value)) this.add(value, span.kind, where)
    }
  }

  private add(value: string, kind: string, where: string): void {
    const id = secretId(value)
    if (!this.found.has(id)) this.found.set(id, { id, kind, where, preview: mask(value, kind), value })
  }

  /** Text beyond the scan limit is dropped, never passed through unchecked. */
  redact(text: string): string {
    let t = text.slice(0, MAX_SCAN)
    const cached = this.scanned.get(t)
    let spans: Span[] = cached ? cached.map((s) => ({ ...s })) : allSpans(t)
    let added = false
    for (const f of this.found.values()) {
      // Short values ("root", "abcd") would shred ordinary words if replaced everywhere.
      if (f.value.length < 6) continue
      for (let i = t.indexOf(f.value); i >= 0; i = t.indexOf(f.value, i + 1)) {
        spans.push({ start: i, end: i + f.value.length, kind: f.kind })
        added = true
      }
    }
    if (!cached || added) spans = merge(spans)
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i]!
      const value = t.slice(span.start, span.end)
      if (this.allowed(value) || this.keep.has(secretId(value))) continue
      t = `${t.slice(0, span.start)}[redacted: ${span.kind}]${t.slice(span.end)}`
    }
    return t
  }

  /** Redacts everything found so far without scanning for more; for a whole value that is secret by position. */
  redactWhole(text: string, kind: string, where: string): string {
    if (!text) return text
    this.add(text, kind, where)
    return this.keep.has(secretId(text)) ? text : `[redacted: ${kind}]`
  }

  findings(): SecretFinding[] {
    return [...this.found.values()].map(({ value: _, ...f }) => f)
  }

  /** What is still detectable in finished text, ignoring what the person chose to keep. */
  leftovers(text: string): SecretSource[] {
    let t = text
    for (const f of this.found.values()) if (this.keep.has(f.id)) t = t.split(f.value).join(" ")
    return merge(allSpans(t))
      .map((s) => ({ where: "assembled text", text: t.slice(s.start, s.end) }))
      .filter((s) => !this.allowed(s.text) && !this.keep.has(secretId(s.text)))
  }
}

/** One-off scan of a single text, such as a review body. */
export function redactText(
  text: string,
  where: string,
  keep?: ReadonlySet<string>,
  allow?: ReadonlySet<string>,
): { text: string; findings: SecretFinding[] } {
  const r = new Redactor(keep, allow)
  r.scan({ where, text })
  return { text: r.redact(text), findings: r.findings() }
}
