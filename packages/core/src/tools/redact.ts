/** Removes anything that looks like a credential from text that may be shown or logged. */
export function redact(text: string): string {
  return text
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, "[redacted]")
    .replace(/\bgl[a-z]{2,8}-[A-Za-z0-9_.-]{16,}/g, "[redacted]")
    .replace(/\b(authorization:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/\b(bearer|token)(\s+)[A-Za-z0-9._\-]{20,}/gi, "$1$2[redacted]")
    .replace(/(\b[a-z][a-z0-9+.\-]*:\/\/)[^\/\s@"']+@/gi, "$1[redacted]@")
}
