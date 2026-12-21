import Markdown, { type Components } from "react-markdown"
import { cx } from "./cx"

/**
 * Validates that a URL is strictly `https://` per §4.8 (Untrusted content).
 * Rejects `http:`, `javascript:`, `data:`, `file:`, `mailto:`, protocol-relative `//`, and relative paths.
 */
export function isSafeHttpsUrl(raw: string | undefined | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:") return null
    if (!parsed.hostname) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export interface MarkdownViewProps {
  content: string
  /**
   * Optional hook for the host shell (e.g. Tauri `openUrl`) to open verified `https://` links
   * in the user's default browser. When provided, default navigation is prevented.
   */
  onOpenExternalUrl?: (url: string) => void
  className?: string
}

const DISALLOWED_ELEMENTS = ["script", "style", "iframe", "object", "embed", "form", "input"] as const

/**
 * Sanitized Markdown renderer for untrusted PR descriptions, briefs, transcripts, and chat (§4.8).
 * - Never renders raw HTML (no `rehype-raw`, `skipHtml` enabled).
 * - Blocks all images (`<img>` is never rendered; a safe text placeholder is shown instead so zero requests are made).
 * - Allows only verified `https://` links; non-https links are rendered as inert text.
 */
export function MarkdownView({ content, onOpenExternalUrl, className }: MarkdownViewProps) {
  const components: Components = {
    a: ({ href, children }) => {
      const safeUrl = isSafeHttpsUrl(href)
      if (!safeUrl) {
        return (
          <span className="mf-markdown__blocked-link" title="Blocked non-HTTPS link">
            {children}
          </span>
        )
      }
      return (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (onOpenExternalUrl) {
              e.preventDefault()
              onOpenExternalUrl(safeUrl)
            }
          }}
        >
          {children}
        </a>
      )
    },
    img: ({ alt }) => (
      <span className="mf-markdown__blocked-img" role="note" aria-label="Blocked image">
        [image blocked{alt ? `: ${alt}` : ""}]
      </span>
    ),
  }

  return (
    <div className={cx("mf-markdown", className)}>
      <Markdown
        skipHtml
        disallowedElements={DISALLOWED_ELEMENTS}
        urlTransform={(url, key) => {
          if (key === "src") return ""
          return isSafeHttpsUrl(url) ?? ""
        }}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  )
}
