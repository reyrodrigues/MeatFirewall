import { Component, Fragment, memo, useMemo, type ReactNode } from "react"
import Markdown, { type Components, type Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import { markHiddenUnicode } from "@meatfirewall/shared"
import { findFileRefs, isSafeHttpsUrl, parseFileRef, type FileRef } from "../review/chat/fileRefs.ts"
import { cx } from "./cx"

export { isSafeHttpsUrl }

export interface MarkdownViewProps {
  content: string
  /**
   * Optional hook for the host shell (e.g. Tauri `openUrl`) to open verified `https://` links
   * in the user's default browser. Links do nothing without it.
   */
  onOpenExternalUrl?: (url: string) => void
  /** Optional hook to open repo-relative `path/to/file.ts:12` references inside the app. */
  onOpenFile?: (path: string, line?: number) => void
  /** The code a ```suggestion would replace. Without it such a block is shown as any other. */
  suggestionFor?: string
  className?: string
}

/** GitLab writes how many lines above and below the commented one go too: `suggestion:-2+0`. Only those that are known can be shown as taken out. */
function replaces(name: string, code: string): boolean {
  const range = /^language-suggestion(?::-(\d+)\+(\d+))?$/.exec(name)
  return Boolean(range && (range[1] === undefined || (Number(range[1]) === code.split("\n").length - 1 && range[2] === "0")))
}

/** What a suggestion takes out and puts in. */
function Suggestion({ from, to }: { from: string; to: string }) {
  const lines = (text: string, kind: "del" | "add") =>
    text.split("\n").map((l, i) => (
      <span key={`${kind}${i}`} className={`mf-suggestion__${kind}`}>
        {l || " "}
      </span>
    ))
  return (
    <div className="mf-suggestion" role="group" aria-label="Suggested change">
      <span className="mf-suggestion__head">Suggested change</span>
      <pre>
        <code>
          {lines(from, "del")}
          {to && lines(to.replace(/\n$/, ""), "add")}
        </code>
      </pre>
    </div>
  )
}

interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
  data?: unknown
}

const fileLink = (ref: FileRef, child: MdNode): MdNode => ({
  type: "link",
  url: "",
  data: { hProperties: { "data-file": ref.path, "data-line": ref.line } },
  children: [child],
})

function linkFiles(node: MdNode) {
  if (!node.children || node.type === "link" || node.type === "linkReference") return
  node.children = node.children.flatMap((child): MdNode[] => {
    if (child.type === "inlineCode") {
      const ref = parseFileRef(child.value!)
      return ref ? [fileLink(ref, child)] : [child]
    }
    if (child.type !== "text") {
      linkFiles(child)
      return [child]
    }
    const text = child.value!
    const out: MdNode[] = []
    let at = 0
    for (const { index, raw, ref } of findFileRefs(text)) {
      if (index > at) out.push({ type: "text", value: text.slice(at, index) })
      out.push(fileLink(ref, { type: "text", value: raw }))
      at = index + raw.length
    }
    if (!at) return [child]
    if (at < text.length) out.push({ type: "text", value: text.slice(at) })
    return out
  })
}

const remarkFileRefs = () => (tree: unknown) => linkFiles(tree as MdNode)
// Tables, bare links, task lists and struck out text, as GitHub and GitLab show them.
const PLUGINS: Options["remarkPlugins"] = [[remarkGfm, { singleTilde: false }]]
const FILE_REF_PLUGINS: Options["remarkPlugins"] = [...PLUGINS, remarkFileRefs]
const DISALLOWED_ELEMENTS = ["script", "style", "iframe", "object", "embed", "form"] as const

const urlTransform = (url: string, key: string): string => {
  if (key === "src") return ""
  return isSafeHttpsUrl(url) ?? ""
}

/** Plain text fallback if the parser ever throws on hostile input. Resets automatically when `content` changes. */
class MarkdownFallback extends Component<{ content: string; children: ReactNode }, { failed: boolean; failedOn: string | null }> {
  state: { failed: boolean; failedOn: string | null } = { failed: false, failedOn: null }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props: { content: string }, state: { failed: boolean; failedOn: string | null }) {
    if (!state.failed) return null
    if (state.failedOn === null) return { failedOn: props.content }
    if (state.failedOn !== props.content) return { failed: false, failedOn: null }
    return null
  }

  render() {
    return this.state.failed ? <p className="mfc-plain">{this.props.content}</p> : this.props.children
  }
}

/**
 * Sanitized Markdown renderer for untrusted PR descriptions, briefs, transcripts, and chat (§4.8).
 * - Never renders raw HTML (no `rehype-raw`, `skipHtml` enabled).
 * - Blocks all images (`<img>` is never rendered; a safe text placeholder is shown instead so zero requests are made).
 * - Allows only verified `https://` links without credentials; non-https links are rendered as inert text.
 * - Optionally turns repo-relative `path/to/file.ts:12` references into clickable buttons when `onOpenFile` is provided.
 */
export const MarkdownView = memo(function MarkdownView({
  content,
  onOpenExternalUrl,
  onOpenFile,
  suggestionFor,
  className,
}: MarkdownViewProps) {
  const components = useMemo<Components>(
    () => ({
      a: ({ node, href, children }) => {
        if (onOpenFile) {
          const props = node?.properties ?? {}
          const file =
            typeof props["data-file"] === "string"
              ? { path: props["data-file"], line: Number(props["data-line"]) }
              : parseFileRef(href ?? "")
          if (file) {
            return (
              <button
                type="button"
                className="mfc-ref"
                title={`Open ${file.path} at line ${file.line}`}
                onClick={() => onOpenFile(file.path, file.line)}
              >
                {children}
              </button>
            )
          }
        }
        const safeUrl = isSafeHttpsUrl(href)
        // An address written out is its own text: nothing to warn of, and nothing to add.
        const text = typeof children === "string" ? children : ""
        if (!safeUrl && /^(?:https?:\/\/|www\.|[^\s@]+@)\S+$/.test(text)) return <>{children}</>
        if (!safeUrl) {
          return (
            <span className="mf-markdown__blocked-link" title="Blocked non-HTTPS link">
              {children}
            </span>
          )
        }
        const host = new URL(safeUrl).hostname
        // A button, not an anchor: the webview can never navigate to it, not even by a middle click or a drag.
        return (
          <button type="button" role="link" className="mf-markdown__link" title={safeUrl} onClick={() => onOpenExternalUrl?.(safeUrl)}>
            {children}
            {!text.startsWith(`https://${host}`) && (
              <span className="mf-markdown__host" aria-hidden="true">
                {" "}
                ({host})
              </span>
            )}
          </button>
        )
      },
      pre: ({ node, children }) => {
        const code = node?.children[0]
        const names = code?.type === "element" ? code.properties.className : undefined
        if (
          suggestionFor === undefined ||
          code?.type !== "element" ||
          !Array.isArray(names) ||
          !names.some((n) => replaces(String(n), suggestionFor))
        )
          return <pre>{children}</pre>
        return (
          <Suggestion from={markHiddenUnicode(suggestionFor)} to={code.children.map((c) => (c.type === "text" ? c.value : "")).join("")} />
        )
      },
      // A long path breaks after a slash, not inside a name.
      code: ({ children, className }) => (
        <code className={className}>
          {typeof children === "string" && /^\S*\/\S*$/.test(children)
            ? children.split(/(?<=\/)/).map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && <wbr />}
                  {part}
                </Fragment>
              ))
            : children}
        </code>
      ),
      // Raw HTML is skipped, so this is always the box of a task list.
      input: ({ checked }) => (
        <span className="mf-markdown__task" role="img" aria-label={checked ? "Done:" : "To do:"} data-done={checked || undefined} />
      ),
      table: ({ children }) => (
        <div className="mf-markdown__table" role="region" aria-label="Table" tabIndex={0}>
          <table>{children}</table>
        </div>
      ),
      img: ({ alt }) => (
        <span className="mf-markdown__blocked-img" role="note" aria-label="Blocked image">
          [image blocked{alt ? `: ${alt}` : ""}]
        </span>
      ),
    }),
    [onOpenExternalUrl, onOpenFile, suggestionFor],
  )

  const visible = useMemo(() => markHiddenUnicode(content), [content])

  return (
    <div className={cx("mf-markdown", className)}>
      <MarkdownFallback content={visible}>
        <Markdown
          skipHtml
          disallowedElements={DISALLOWED_ELEMENTS}
          remarkPlugins={onOpenFile ? FILE_REF_PLUGINS : PLUGINS}
          urlTransform={urlTransform}
          components={components}
        >
          {visible}
        </Markdown>
      </MarkdownFallback>
    </div>
  )
})
