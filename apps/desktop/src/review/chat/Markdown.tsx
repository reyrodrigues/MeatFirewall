/**
 * Model output is untrusted. No raw HTML, no images, https links only (handed to the host to
 * open outside the app), and file references that stay inside the repo.
 */
import { Component, memo, type ReactNode } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import { findFileRefs, httpsUrl, parseFileRef, type FileRef } from "./fileRefs.ts"

interface Node { type: string; value?: string; url?: string; children?: Node[]; data?: unknown }

const fileLink = (ref: FileRef, child: Node): Node => ({
  type: "link",
  url: "",
  data: { hProperties: { "data-file": ref.path, "data-line": ref.line } },
  children: [child],
})

function linkFiles(node: Node) {
  if (!node.children || node.type === "link" || node.type === "linkReference") return
  node.children = node.children.flatMap((child): Node[] => {
    if (child.type === "inlineCode") {
      const ref = parseFileRef(child.value!)
      return ref ? [fileLink(ref, child)] : [child]
    }
    if (child.type !== "text") {
      linkFiles(child)
      return [child]
    }
    const text = child.value!
    const out: Node[] = []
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

const remarkFileRefs = () => (tree: unknown) => linkFiles(tree as Node)

export interface MarkdownProps {
  text: string
  onOpenFile?: (path: string, line?: number) => void
  onOpenLink: (url: string) => void
}

/** Plain text if the parser ever chokes on hostile input. */
class Fallback extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? <p className="mfc-plain">{this.props.text}</p> : this.props.children
  }
}

export const Markdown = memo(function Markdown({ text, onOpenFile, onOpenLink }: MarkdownProps) {
  const fileButton = (ref: FileRef, children: ReactNode) =>
    onOpenFile
      ? <button type="button" className="mfc-ref" title={`Open ${ref.path} at line ${ref.line}`} onClick={() => onOpenFile(ref.path, ref.line)}>{children}</button>
      : <>{children}</>
  const components: Components = {
    a({ node, href, children }) {
      const props = node?.properties ?? {}
      const file = typeof props["data-file"] === "string"
        ? { path: props["data-file"], line: Number(props["data-line"]) }
        : parseFileRef(href ?? "")
      if (file) return fileButton(file, children)
      const url = httpsUrl(href)
      if (!url) return <>{children}</>
      // A button, not an anchor: the webview can never navigate to it.
      return <button type="button" role="link" className="mfc-link" title={url} onClick={() => onOpenLink(url)}>{children}</button>
    },
    img: ({ alt }) => <span className="mfc-noimg">[image not loaded{alt ? `: ${alt}` : ""}]</span>,
  }
  return (
    <Fallback key={text} text={text}>
      <ReactMarkdown remarkPlugins={[remarkFileRefs]} components={components}>{text}</ReactMarkdown>
    </Fallback>
  )
})
