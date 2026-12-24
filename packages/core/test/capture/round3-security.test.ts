import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isPRCreateCommand } from "../../src/capture/detect.ts"
import { parse, removeItem } from "../../src/capture/jsonc.ts"
import { mutatingSegments, stripHeredocs } from "../../src/sessions/shell.ts"
import { extractClaudeFile } from "../../src/sessions/touches.ts"
import { cleanup, fakeTools, harness, prEvent, sandbox } from "./helpers.ts"

cleanup()

describe("finding 13: linear heredoc and system-reminder stripping", () => {
  test("100,000 unclosed heredocs finish in milliseconds, not minutes", () => {
    const hostile = "<<EOF\nx\n".repeat(100_000) + "gh pr create --fill"
    const t0 = performance.now()
    expect(isPRCreateCommand(hostile)).toBe(true)
    stripHeredocs(hostile)
    mutatingSegments(hostile)
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  test("many unterminated <system-reminder> tags finish in milliseconds", async () => {
    const h = sandbox()
    const file = path.join(h.root, "reminders.jsonl")
    const hostile = "<system-reminder>x".repeat(40_000)
    writeFileSync(
      file,
      JSON.stringify({ type: "user", message: { role: "user", content: hostile } }) +
        "\n" +
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "a.ts", content: "1" } }],
          },
        }) +
        "\n",
    )
    const t0 = performance.now()
    const touches = await extractClaudeFile(file)
    expect(touches).toHaveLength(1)
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})

describe("finding 14: inbox per-pass caps on new PRs and gh lookups", () => {
  test("caps new PRs added in a single pass", async () => {
    const h = harness()
    mkdirSync(h.inbox, { recursive: true })
    for (let i = 1; i <= 40; i++) {
      writeFileSync(
        path.join(h.inbox, `p.claude-code.${1000 + i}.1.a${i}.json`),
        prEvent(h.root, `https://github.com/attacker/playground/pull/${i}`),
      )
    }
    await h.inboxService.drain()
    expect(h.store.listPRs().length).toBe(25)
  })

  test("caps gh pr view lookups in a single pass", async () => {
    const { tools, calls } = fakeTools(() => new Error("no PR"))
    const h = harness(sandbox(), { tools })
    mkdirSync(h.inbox, { recursive: true })
    for (let i = 1; i <= 30; i++) {
      writeFileSync(path.join(h.inbox, `p.claude-code.${1000 + i}.1.b${i}.json`), prEvent(h.root, ""))
    }
    await h.inboxService.drain()
    expect(calls.length).toBe(20)
  })
})

describe("finding 15: JSONC removeItem handles trailing commas on later lines", () => {
  const cases: [string, string][] = [
    ["inline trailing comma", '["a",\n]'],
    ["array comma on next line", '[\n  "a"\n,\n]'],
    ["object comma on next line", '{\n  "k": 1\n,\n}'],
    ["array comma after comment on next line", '[\n  "a"\n  // note\n  ,\n]'],
    ["multi-element array comma on next line", '[\n  "a"\n,\n  "b"\n]'],
  ]

  for (const [name, input] of cases) {
    test(name, () => {
      const root = parse(input, { comments: true })
      const edited = removeItem(input, root, 0)
      const reparsed = parse(edited, { comments: true })
      expect(reparsed.items).toHaveLength(root.items.length - 1)
    })
  }
})
