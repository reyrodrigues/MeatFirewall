import { describe, expect, test } from "bun:test"
import { diffTools } from "../../src/sessions/index.ts"
import { harness, prFile, reply, say, promptOf } from "./fakes.ts"

const block = (prefix: string, word: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}const ${word}${i} = ${i}`)

describe("with the real DiffTools", () => {
  // A rewrite large enough to be split into paired chunks, plus a second hunk.
  const patch = [
    "@@ -1,701 +1,701 @@",
    " // head",
    ...block("-", "old", 700),
    ...block("+", "new", 700),
    "@@ -900,2 +900,2 @@",
    " keep",
    "-last",
    "+LAST",
  ].join("\n")
  const file = prFile("big.ts", { patch, additions: 701, deletions: 701 })

  test("the chunk walkthroughs together show every changed row exactly once", async () => {
    // The model's step points at nothing useful, so code supplies the steps.
    const h = harness({
      files: [file],
      script: () => say(reply({ steps: [{ title: "s", note: "", rows: [[0, 1]] }] })),
      deps: { diff: diffTools },
    })
    const diff = diffTools.fileDiff(file, {})!
    const changed = diff.split("\n").flatMap((l, i) => (/^[+-](?![+-]{2} )/.test(l) ? [i] : []))
    const { chunks } = diffTools.chunkDiff(diff)
    expect(chunks.length).toBeGreaterThan(3)

    await h.service.startBriefs({ prId: h.prId })
    await h.runtime.idle()
    expect(h.store.getBrief(h.prId, "big.ts")!.chunkTitles).toHaveLength(chunks.length)

    const shown: number[] = []
    for (const chunk of chunks) {
      const { brief } = await h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: chunk.index })
      for (const step of brief.steps ?? []) {
        for (const [from, to] of step.rows) for (let i = from; i <= to; i++) if (changed.includes(i)) shown.push(i)
      }
    }
    await h.runtime.idle()
    expect(shown.sort((a, b) => a - b)).toEqual(changed)

    h.llm.script = () => say("ok")
    await h.service.send({ prId: h.prId, path: "big.ts", text: "q", chunkIndex: 1 })
    await h.runtime.idle()
    expect((await h.service.listMessages({ prId: h.prId, path: "big.ts" })).messages.at(-1)!.status).toBe("done")
    expect(promptOf(h.calls.at(-1)!)).toContain("Review ONLY chunk 2")
  })
})
