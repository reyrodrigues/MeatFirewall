import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MarkdownView, isSafeHttpsUrl } from "./MarkdownView"

afterEach(cleanup)

describe("isSafeHttpsUrl", () => {
  it("accepts valid https URLs only", () => {
    expect(isSafeHttpsUrl("https://github.com/org/repo/pull/1")).toBe("https://github.com/org/repo/pull/1")
    expect(isSafeHttpsUrl("  https://docs.example.com/a?b=1#c  ")).toBe("https://docs.example.com/a?b=1#c")
  })

  it("rejects non-https protocols and relative URLs", () => {
    expect(isSafeHttpsUrl("http://example.com")).toBeNull()
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBeNull()
    expect(isSafeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull()
    expect(isSafeHttpsUrl("file:///etc/passwd")).toBeNull()
    expect(isSafeHttpsUrl("mailto:test@example.com")).toBeNull()
    expect(isSafeHttpsUrl("//evil.example/path")).toBeNull()
    expect(isSafeHttpsUrl("/relative/path")).toBeNull()
    expect(isSafeHttpsUrl("")).toBeNull()
    expect(isSafeHttpsUrl("https://user:pass@example.com/a")).toBeNull()
    expect(isSafeHttpsUrl("https://user@example.com/a")).toBeNull()
  })
})

describe("MarkdownView (§4.8 untrusted content)", () => {
  it("blocks all images so zero <img> elements are rendered", () => {
    const md = [
      "![remote tracker](https://evil.example/pixel.png)",
      "![http img](http://evil.example/a.jpg)",
      "![data img](data:image/png;base64,AAAA)",
      "![relative](./local.png)",
    ].join("\n\n")

    const { container } = render(<MarkdownView content={md} />)
    expect(container.querySelectorAll("img")).toHaveLength(0)
    expect(screen.getByText("[image blocked: remote tracker]")).toBeTruthy()
    expect(screen.getByText("[image blocked: http img]")).toBeTruthy()
  })

  it("allows https links and routes clicks to onOpenExternalUrl", async () => {
    const user = userEvent.setup()
    const onOpen = vi.fn()
    const { container } = render(<MarkdownView content="See [GitHub](https://github.com/foo/bar)." onOpenExternalUrl={onOpen} />)

    const link = screen.getByRole("link", { name: "GitHub" })
    // Nothing the webview itself could navigate to.
    expect(container.querySelectorAll("a, [href]")).toHaveLength(0)
    expect(link.getAttribute("title")).toBe("https://github.com/foo/bar")
    expect(link.textContent).toContain("(github.com)")

    await user.click(link)
    expect(onOpen).toHaveBeenCalledWith("https://github.com/foo/bar")
  })

  it("renders non-https links as inert text without <a> tags", () => {
    const md = [
      "[HTTP link](http://example.com)",
      "[JS link](javascript:alert(1))",
      "[File link](file:///etc/passwd)",
      "[Proto-relative](//evil.example/x)",
    ].join(" | ")

    const { container } = render(<MarkdownView content={md} />)
    expect(container.querySelectorAll("a")).toHaveLength(0)
    expect(screen.getByText("HTTP link")).toBeTruthy()
    expect(screen.getByText("JS link")).toBeTruthy()
    expect(screen.getByText("File link")).toBeTruthy()
    expect(screen.getByText("Proto-relative")).toBeTruthy()
  })

  it("shows tables, task lists and bare addresses, and strikes out no address", () => {
    const md =
      "| File | Why |\n| --- | --- |\n| `a.ts` | Types |\n\n- [x] Tested\n\nhttps://ok.example.com/a http://plain.example.com ann@example.com"
    const { container } = render(<MarkdownView content={md} />)
    expect(screen.getByRole("cell", { name: "Types" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "Table" }).tabIndex).toBe(0)
    expect(screen.getByRole("img", { name: "Done:" })).toBeTruthy()
    expect(container.querySelector("input, a, .mf-markdown__blocked-link")).toBeNull()
    expect(screen.getByRole("link").textContent).toBe("https://ok.example.com/a")
    expect(container.textContent).toContain("http://plain.example.com ann@example.com")
  })

  it("names the host of a link whose text is another address", () => {
    render(<MarkdownView content="[https://good.example](https://evil.example/x)" />)
    expect(screen.getByRole("link").textContent).toContain("(evil.example)")
  })

  it("strips raw HTML such as script and iframe tags", () => {
    const md = `Hello <script>window.__pwned = true</script><iframe src="https://evil.example"></iframe><img src="x" onerror="alert(1)" /> world`
    const { container } = render(<MarkdownView content={md} />)
    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("iframe")).toBeNull()
    expect(container.querySelector("img")).toBeNull()
    expect(container.textContent).toContain("Hello")
    expect(container.textContent).toContain("world")
  })

  it("renders file references as buttons when onOpenFile is provided and preserves DOM while streaming", async () => {
    const user = userEvent.setup()
    const onOpenFile = vi.fn()
    const { container, rerender } = render(<MarkdownView content="Check `src/app.ts:42` first" onOpenFile={onOpenFile} />)
    const rootDiv = container.firstElementChild
    const btn = screen.getByRole("button", { name: "src/app.ts:42" })
    await user.click(btn)
    expect(onOpenFile).toHaveBeenCalledWith("src/app.ts", 42)

    rerender(<MarkdownView content="Check `src/app.ts:42` first, then continue." onOpenFile={onOpenFile} />)
    expect(container.firstElementChild).toBe(rootDiv)
  })
})

describe("suggested changes", () => {
  const show = (info: string, from = "a\nb") => {
    cleanup()
    render(<MarkdownView content={`\`\`\`${info}\nnew\n\`\`\``} suggestionFor={from} />)
    return Boolean(screen.queryByRole("group", { name: "Suggested change" }))
  }
  it("are shown as such as GitHub writes them, and as GitLab does when the replaced lines are known", () => {
    expect(show("suggestion")).toBe(true)
    expect(show("suggestion:-1+0")).toBe(true)
    // These take more than the lines at hand, so what goes cannot be shown.
    expect(show("suggestion:-3+0")).toBe(false)
    expect(show("suggestion:-1+2")).toBe(false)
  })
})
