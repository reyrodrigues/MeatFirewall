/**
 * Detection and visible marking for bidirectional control and invisible Unicode characters
 * (Trojan Source, CVE-2021-42574, and homoglyph/zero-width identifier spoofing).
 */

/** Bidirectional controls (LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI, LRM/RLM, ALM). */
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/** Bidi controls plus zero-width and invisible format characters (ZWSP/ZWNJ/ZWJ, BOM, soft hyphen, word joiner). */
export const HIDDEN_UNICODE_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g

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
