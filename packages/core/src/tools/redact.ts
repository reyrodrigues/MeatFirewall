/** Removes anything that looks like a credential from text that may be shown or logged. */
const TOKEN_RE =
  /\b(?:(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|(?:gsk|fw)_[A-Za-z0-9]{8,}|csk-[A-Za-z0-9_-]{8,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|gl[a-z]{2,8}-[A-Za-z0-9_.-]{16,}|AIza[0-9A-Za-z_-]{16,})/g

export function redact(text: string): string {
  return text
    .replace(TOKEN_RE, "[redacted]")
    .replace(/\b(authorization:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/\b(?:bearer\s+[A-Za-z0-9._~+/=-]{8,}|token\s+[A-Za-z0-9._-]{20,})/gi, "[redacted]")
    .replace(/(\b[a-z][a-z0-9+.\-]*:\/\/)[^\/\s@"']+@/gi, "$1[redacted]@")
}
