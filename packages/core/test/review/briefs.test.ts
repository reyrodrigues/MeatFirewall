import { describe, expect, test } from "bun:test"
import { AppError, type Brief } from "@meatfirewall/shared"
import {
  callTool,
  diffText,
  fakeDiffTools,
  failWith,
  fileInPrompt,
  gate,
  harness,
  hunk,
  prFile,
  promptOf,
  reply,
  say,
  until,
} from "./fakes.ts"

/** Rows: 0,1 preamble; 2 header; 3 context; 4,5 change; 6 context; 7 header; 8,9 change. */
const twoHunks = diffText("a.ts", hunk(1, " x", "-a", "+b", " y"), hunk(40, "-c", "+d"))

async function run(h: ReturnType<typeof harness>, force?: boolean) {
  const out = await h.service.startBriefs({ prId: h.prId, force })
  await h.runtime.idle()
  return out
}

describe("file briefs", () => {
  test("briefs every file including lockfiles, skips user low-touch patterns and pure renames without a call, and reopening costs nothing", async () => {
    const h = harness({
      files: [
        prFile("a.ts"),
        prFile("bun.lock"),
        prFile("gen/x.ts"),
        prFile("m.ts", { status: "renamed", previousPath: "n.ts", additions: 0, deletions: 0, patch: undefined }),
      ],
    })
    h.store.settings = { ...h.store.settings, lowTouchPatterns: ["gen/"] }
    h.gh.diffs["m.ts"] = "diff --git a/n.ts b/m.ts\nsimilarity index 100%\nrename from n.ts\nrename to m.ts"
    expect((await run(h)).started).toBe(true)
    expect(h.calls).toHaveLength(2)
    const state = await h.service.getBriefs(h.prId)
    expect(state).toMatchObject({ status: "done", done: 4, total: 4, error: null })
    expect(state.briefs.find((b) => b.path === "bun.lock")).toMatchObject({ lowTouch: false })
    expect(state.briefs.find((b) => b.path === "gen/x.ts")?.lowTouchReason).toContain("your low-touch pattern")
    expect(state.briefs.find((b) => b.path === "m.ts")?.lowTouchReason).toContain("Moved from n.ts")
    expect(h.of("briefs.progress").at(-1)).toMatchObject({ status: "done", done: 4 })
    await run(h)
    expect(h.calls).toHaveLength(2)
  })

  test("rows are checked against the diff and uncovered changes become a final step", async () => {
    const h = harness({
      script: () =>
        say(
          reply({
            steps: [
              {
                title: "First",
                note: "n",
                rows: [
                  [4, 5],
                  [90, 99],
                ],
              },
              { title: "Bogus", note: "n", rows: [[500, 600]] },
            ],
            sessions: ["sess1234", "invented-session"],
          }),
        ),
    })
    h.gh.diffs["a.ts"] = twoHunks
    await run(h)
    const brief = h.store.getBrief(h.prId, "a.ts")!
    expect(brief.steps.map((s) => [s.title, s.rows])).toEqual([
      ["First", [[4, 5]]],
      ["Remaining changes", [[8, 9]]],
    ])
    expect(brief.sessions).toEqual(["sess1234abcd"])
    expect(promptOf(h.calls[0]!)).toContain("8| -c")
  })

  test("blank lines the model left out join the nearest step, those within a missed change stay with it", async () => {
    const steps = [
      { title: "First", note: "n", rows: [[4, 4]] },
      { title: "Second", note: "n", rows: [[7, 7]] },
    ]
    const h = harness({ script: () => say(reply({ steps })) })
    const brief = async (...lines: string[]) => {
      h.gh.diffs["a.ts"] = diffText("a.ts", hunk(1, ...lines))
      await h.service.startBriefs({ prId: h.prId, force: true })
      await until(() => h.of("briefs.progress").at(-1)?.status === "done")
      return h.store.getBrief(h.prId, "a.ts")!.steps.map((s) => [s.title, s.rows])
    }
    // Rows 0 to 2 are the headers.
    expect(await brief(" x", "+a", "+", " y", "+b", "+  ")).toEqual([
      ["First", [[4, 5]]],
      ["Second", [[7, 8]]],
    ])
    expect(await brief(" x", "+a", " z", " y", "+b", " z", "+c", "+", "+d")).toEqual([
      ["First", [[4, 4]]],
      ["Second", [[7, 7]]],
      ["Remaining changes", [[9, 11]]],
    ])
  })

  test("a concern keeps the rows that exist, and is kept without any", async () => {
    const concerns = [
      {
        text: "Here",
        rows: [
          [4, 5],
          [90, 99],
        ],
      },
      "Plain",
      { text: "Odd", rows: "4-5" },
    ]
    const h = harness({ script: () => say(reply({ concerns })) })
    h.gh.diffs["a.ts"] = twoHunks
    await run(h)
    expect(h.store.getBrief(h.prId, "a.ts")).toMatchObject({ concerns: ["Here", "Plain", "Odd"], concernRows: [[[4, 5]], [], []] })
  })

  test("with no usable step there is one per hunk", async () => {
    const h = harness()
    h.gh.diffs["a.ts"] = twoHunks
    await run(h)
    expect(h.store.getBrief(h.prId, "a.ts")!.steps.map((s) => s.rows)).toEqual([[[2, 6]], [[7, 9]]])
  })

  test("unusable JSON gets one repair; a file that stays broken does not stop the others", async () => {
    const h = harness({
      files: [prFile("a.ts"), prFile("b.ts")],
      script: (req) => {
        if (fileInPrompt(req) === "b.ts") return say("not json at all")
        return req.messages.length === 1 ? say('{"severity": 9}') : say("```json\n" + reply({ severity: 4 }) + "\n```")
      },
    })
    await run(h)
    expect(h.calls).toHaveLength(4)
    expect(h.calls.map(promptOf).join("\n")).toContain("severity: ")
    expect(h.store.getBrief(h.prId, "a.ts")!.severity).toBe(4)
    expect(h.store.getBrief(h.prId, "b.ts")!.error).toContain("usable brief")
    expect((await h.service.getBriefs(h.prId)).status).toBe("done")
    // The failed one is tried again next time, the good one is not.
    h.llm.script = () => say(reply())
    await run(h)
    expect(h.calls).toHaveLength(5)
  })

  test("truncation retries once with double the limit, within the model's maximum", async () => {
    let n = 0
    const h = harness({ script: () => (n++ === 0 ? say("{", "max_tokens") : say(reply())) })
    h.store.models = [
      { connectionId: "c", id: "m", name: "m", contextWindow: null, maxOutput: 20_000, efforts: [], defaultEffort: null, tools: null },
    ]
    await run(h)
    expect(h.calls.map((c) => c.maxTokens)).toEqual([16_000, 20_000])
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()

    const again = harness({ script: () => say("{", "max_tokens") })
    await run(again)
    expect(again.calls).toHaveLength(2)
    expect(again.store.getBrief(again.prId, "a.ts")!.error).toContain("ran out of output")
  })

  test("a refusal is recorded without a repair request", async () => {
    const h = harness({ script: () => say("", "refusal") })
    await run(h)
    expect(h.calls).toHaveLength(1)
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toContain("declined")
  })

  test("rate limits back off, honouring retry-after", async () => {
    let n = 0
    const h = harness({
      script: () =>
        n++ < 2 ? failWith(new AppError("llm_rate_limit", "slow down", n === 1 ? { retryAfterMs: 7000 } : undefined)) : say(reply()),
    })
    await run(h)
    expect(h.sleeps).toEqual([7000, 4000])
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()
  })

  test("an auth failure stops the whole run with one error", async () => {
    const h = harness({
      files: ["a", "b", "c", "d", "e", "f"].map((n) => prFile(`${n}.ts`)),
      script: () => failWith(new AppError("llm_auth", "The key was rejected.")),
    })
    await run(h)
    expect(h.calls.length).toBeLessThanOrEqual(3)
    expect(h.of("toast")).toHaveLength(1)
    expect(h.store.listBriefs(h.prId)).toHaveLength(0)
    expect(await h.service.getBriefs(h.prId)).toMatchObject({ status: "error", error: "The key was rejected." })
  })

  test("without a model nothing is sent and start says so", async () => {
    const h = harness()
    h.store.settings = { ...h.store.settings, reviewerModel: null }
    await expect(h.service.startBriefs({ prId: h.prId })).rejects.toMatchObject({ code: "no_model" })
    await h.runtime.idle()
    expect(h.calls).toHaveLength(0)
    expect((await h.service.getBriefs(h.prId)).status).toBe("error")
  })

  test("parallelism follows the setting and the connection", async () => {
    let active = 0
    let peak = 0
    const h = harness({
      files: ["a", "b", "c", "d", "e"].map((n) => prFile(`${n}.ts`)),
      script: async function* () {
        peak = Math.max(peak, ++active)
        await new Promise((r) => setTimeout(r, 5))
        active--
        yield* say(reply())
      },
    })
    h.llm.maxParallel = 2
    await run(h)
    expect(peak).toBe(2)
  })

  test("two starts at once run once", async () => {
    const hold = gate()
    const h = harness({
      script: async function* () {
        await hold.wait
        yield* say(reply())
      },
    })
    const [a, b] = await Promise.all([h.service.startBriefs({ prId: h.prId }), h.service.startBriefs({ prId: h.prId })])
    expect([a.started, b.started].sort()).toEqual([false, true])
    expect((await h.service.getBriefs(h.prId)).status).toBe("running")
    hold.open()
    await h.runtime.idle()
    expect(h.calls).toHaveLength(1)
  })

  test("force during a run replaces it and the old answer is never written", async () => {
    const hold = gate()
    let n = 0
    const h = harness({
      script: async function* () {
        if (n++ === 0) {
          await hold.wait // ignores its abort signal
          yield* say(reply({ title: "old" }))
        } else yield* say(reply({ title: "new" }))
      },
    })
    await h.service.startBriefs({ prId: h.prId })
    await until(() => h.calls.length === 1)
    await h.service.startBriefs({ prId: h.prId, force: true })
    await h.runtime.idle()
    hold.open()
    await new Promise((r) => setTimeout(r, 5))
    expect(h.store.getBrief(h.prId, "a.ts")!.title).toBe("new")
    expect(h.of<{ brief: Brief }>("brief.updated").map((e) => e.brief.title)).toEqual(["new"])
  })

  test("force redoes finished briefs", async () => {
    const h = harness()
    await run(h)
    await run(h, true)
    expect(h.calls).toHaveLength(2)
  })

  test("a head change mid-run drops the old result and briefs the new diff", async () => {
    const hold = gate()
    let n = 0
    const h = harness({
      script: async function* () {
        const first = n++ === 0
        if (first) await hold.wait
        yield* say(reply({ title: first ? "old" : "new" }))
      },
    })
    await h.service.startBriefs({ prId: h.prId })
    await until(() => h.calls.length === 1)
    h.gh.head = "c".repeat(40)
    h.gh.files = [prFile("a.ts", { patch: hunk(1, "-old", "+newer") })]
    hold.open()
    await h.runtime.idle()
    const brief = h.store.getBrief(h.prId, "a.ts")!
    expect(brief.title).toBe("new")
    expect(brief.diffHash).toBe(fakeDiffTools.diffHash(h.gh.files[0]!, fakeDiffTools.fileDiff(h.gh.files[0]!, {})))
    expect(h.of<{ brief: Brief }>("brief.updated")).toHaveLength(1)
  })

  test("forgetting a PR mid-run writes nothing", async () => {
    const hold = gate()
    const h = harness({
      script: async function* () {
        await hold.wait
        yield* say(reply())
      },
    })
    await h.service.startBriefs({ prId: h.prId })
    await until(() => h.calls.length === 1)
    await h.service.forget(h.prId)
    hold.open()
    await h.runtime.idle()
    expect(h.store.briefs.size).toBe(0)
  })

  test("a PR deleted by someone else is not an error", async () => {
    const hold = gate()
    const h = harness({
      script: async function* () {
        await hold.wait
        yield* say(reply())
      },
    })
    await h.service.startBriefs({ prId: h.prId })
    await until(() => h.calls.length === 1)
    h.store.prs.clear()
    hold.open()
    await h.runtime.idle()
    expect(h.store.briefs.size).toBe(0)
    expect(h.of("toast")).toHaveLength(0)
  })

  test("the author's imported brief is reused when its hash matches", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")] })
    const imported = (path: string, diffHash: string): Brief => ({
      v: 2,
      path,
      lowTouch: false,
      severity: 5,
      title: "from author",
      what: "",
      why: "",
      intent: "matches",
      concerns: [],
      steps: [{ title: "s", note: "", rows: [[999, 1000]] }],
      sessions: [],
      diffHash,
      origin: "local",
      createdAt: 1,
    })
    const a = h.gh.files[0]!
    h.remoteBriefs.set("a.ts", imported("a.ts", fakeDiffTools.diffHash(a, fakeDiffTools.fileDiff(a, {}))))
    h.remoteBriefs.set("b.ts", imported("b.ts", "another"))
    h.store.getRemoteContext = () => ({
      url: "u",
      author: "x",
      updatedAt: "now",
      context: { files: { "a.ts": {}, "b.ts": {} }, sessions: [{}] },
    })
    const out = await run(h)
    expect(out.remoteContext).toMatchObject({ files: 2, sessions: 1, reusedBriefs: 1 })
    expect(h.calls).toHaveLength(1)
    const brief = h.store.getBrief(h.prId, "a.ts")!
    expect(brief).toMatchObject({ origin: "imported", title: "from author" })
    expect(brief.steps).toHaveLength(1)
    expect(brief.steps[0]!.title).toBe("Change 1")
  })

  test("changed lines without a diff are flagged without asking the model", async () => {
    const h = harness({ files: [prFile("huge.ts", { patch: undefined, additions: 5000, deletions: 0 })] })
    await run(h)
    const brief = h.store.getBrief(h.prId, "huge.ts")!
    expect(brief).toMatchObject({ lowTouch: false, title: "No diff available for this change" })
    expect(brief.concerns[0]).toContain("has not seen")
    expect((await h.service.chunkBrief({ prId: h.prId, path: "huge.ts", chunkIndex: 0 })).brief.title).toBe(brief.title)
    expect(h.calls).toHaveLength(0)
  })

  test("briefs ask for no tools, and a tool call instead of JSON is repaired", async () => {
    const h = harness()
    let n = 0
    h.llm.script = () => (n++ === 0 ? callTool("1", "read_file", { path: ".env" }) : say(reply()))
    await run(h)
    expect(h.calls.every((c) => c.tools === undefined)).toBe(true)
    expect(h.calls[1]!.messages).toHaveLength(1)
  })
})

describe("large files", () => {
  const chunks = [hunk(1, "-a", "+b"), hunk(100, "-c", "+d"), hunk(200, "-e", "+f"), hunk(300, "-g", "+h")]
  const setup = () => {
    const h = harness({ files: [prFile("big.ts", { additions: 900, deletions: 200 })] })
    h.gh.diffs["big.ts"] = diffText("big.ts", ...chunks)
    return h
  }
  const ask = (h: ReturnType<typeof setup>, chunkIndex: number) => h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex })

  test("an overview with chunk titles, then chunks on demand with only the next prefetched", async () => {
    const h = setup()
    h.llm.script = () => say(reply({ chunkTitles: ["one", "two"] }))
    await run(h)
    expect(h.store.getBrief(h.prId, "big.ts")!.chunkTitles).toEqual(["one", "two", "@@ -200,3 +200,3 @@", "@@ -300,3 +300,3 @@"])
    expect(h.calls).toHaveLength(1)

    const [x, y] = await Promise.all([ask(h, 0), ask(h, 0)])
    await h.runtime.idle()
    expect(h.calls).toHaveLength(3) // chunk 0 shared, chunk 1 prefetched, chunk 2 not
    expect(x).toEqual(y)
    expect(x.brief.chunkIndex).toBe(0)
    expect(x.brief.steps.map((s) => s.rows)).toEqual([[[3, 4]]])

    const next = await ask(h, 1)
    await h.runtime.idle()
    expect(next.brief.steps.map((s) => s.rows)).toEqual([[[6, 7]]])
    expect(h.calls).toHaveLength(4) // only chunk 2
  })

  test("an unchanged chunk that moved keeps its brief, with rows at the new position", async () => {
    const h = setup()
    await ask(h, 1)
    await h.runtime.idle()
    const before = h.calls.length
    h.gh.head = "d".repeat(40)
    h.gh.diffs["big.ts"] = diffText(
      "big.ts",
      hunk(1, " pad", " pad", "-a", "+B"),
      ...chunks.slice(1).map((c, i) => c.replace(/@@.*@@/, `@@ -${i},3 +${i + 2},3 @@`)),
    )
    const out = await ask(h, 1)
    await h.runtime.idle()
    expect(out.brief.steps.map((s) => s.rows)).toEqual([[[8, 9]]])
    expect(h.calls.length).toBe(before)
  })

  test("a chunk that changes while being briefed is reported, not shown", async () => {
    const hold = gate()
    const h = setup()
    h.llm.script = async function* () {
      await hold.wait
      yield* say(reply())
    }
    const failure = ask(h, 3).then(
      () => undefined,
      (e: AppError) => e.code,
    )
    await until(() => h.calls.length === 1)
    h.gh.diffs["big.ts"] = diffText("big.ts", ...chunks.slice(0, 3), hunk(300, "-g", "+CHANGED"))
    hold.open()
    expect(await failure).toBe("head_moved")
    await h.runtime.idle()
    expect(h.of("brief.updated")).toHaveLength(0)
  })

  test("a failed chunk throws and is retried next time", async () => {
    const h = setup()
    h.llm.script = () => say("", "refusal")
    await expect(ask(h, 3)).rejects.toMatchObject({ code: "llm_refused" })
    await h.runtime.idle()
    h.llm.script = () => say(reply())
    expect((await ask(h, 3)).brief.title).toBe("Change a value")
  })

  test("force makes chunk briefs stale", async () => {
    const h = setup()
    await run(h)
    await ask(h, 3)
    const before = h.calls.length
    await run(h, true)
    await ask(h, 3)
    expect(h.calls.length).toBe(before + 2) // overview and chunk again
  })
})
