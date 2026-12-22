/**
 * Detection and visible marking for bidirectional control and invisible Unicode characters
 * (Trojan Source, CVE-2021-42574, Unicode tag prompt-smuggling, and zero-width spoofing).
 */

/** Bidirectional controls (LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI, LRM/RLM, ALM). */
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/**
 * Bidi controls plus zero-width, invisible operators, fillers, variation selectors, and Unicode tag
 * characters (U+E0000–U+E007F).
 */
export const HIDDEN_UNICODE_RE =
  /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}]/gu

export function unicodeMarker(ch: string): string {
  const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")
  return `⟦U+${hex}⟧`
}

export function hasHiddenUnicode(text: string): boolean {
  HIDDEN_UNICODE_RE.lastIndex = 0
  return HIDDEN_UNICODE_RE.test(text)
}

export function countHiddenUnicode(text: string): { bidi: number; invisible: number; total: number } {
  const all = text.match(HIDDEN_UNICODE_RE)
  if (!all) return { bidi: 0, invisible: 0, total: 0 }
  const bidi = text.match(BIDI_RE)?.length ?? 0
  return { bidi, invisible: all.length - bidi, total: all.length }
}

/** Replaces each bidi or invisible character with a visible `⟦U+XXXX⟧` marker. */
export function markHiddenUnicode(text: string): string {
  if (!hasHiddenUnicode(text)) return text
  return text.replace(HIDDEN_UNICODE_RE, unicodeMarker)
}

/** Splits text into alternating plain chunks and marked hidden-Unicode characters. */
export function splitHiddenUnicode(text: string): { text: string; hidden: boolean }[] {
  if (!hasHiddenUnicode(text)) return [{ text, hidden: false }]
  const out: { text: string; hidden: boolean }[] = []
  let last = 0
  HIDDEN_UNICODE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HIDDEN_UNICODE_RE.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), hidden: false })
    out.push({ text: unicodeMarker(m[0]), hidden: true })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), hidden: false })
  return out
}
