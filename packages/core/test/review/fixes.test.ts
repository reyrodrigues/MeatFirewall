/** Regressions for the defects found in review of the combined core. */
import { describe, expect, test } from "bun:test"
import {
  AppError,
  type EventName,
  type FileSessionLink,
  type LlmEvent,
  type LlmRequest,
  type PRRecord,
  type SessionRef,
} from "@meatfirewall/shared"
import { fitMessages } from "../../src/review/chat.ts"
import { CoreEventBus } from "../../src/server/events.ts"
import type { Sessions } from "../../src/ports.ts"
import { CONTEXT_SYSTEM } from "../../src/review/written.ts"
import { diffTools } from "../../src/sessions/index.ts"
import {
  diffText,
  failWith,
  fileInPrompt,
  gate,
  harness,
  hunk,
  prFile,
  promptOf,
  reply,
  say,
  sizeOf,
  systemOf,
  until,
  usage,
} from "./fakes.ts"

type H = ReturnType<typeof harness>
const open = async (h: H, force?: boolean) => {
  await h.service.startBriefs({ prId: h.prId, force })
  await h.runtime.idle()
}
/** Without the request that works out what a pull request without context is for. */
const briefCalls = (h: H) => h.calls.filter((c) => !systemOf(c).startsWith(CONTEXT_SYSTEM))
const window = (contextWindow: number) => [
  { connectionId: "c", id: "m", name: "m", contextWindow, maxOutput: null, efforts: [], defaultEffort: null, tools: true },
]
/** A host that refuses anything that does not fit its window. */
const fitting = (tokens: number, then: (req: LlmRequest) => AsyncIterable<LlmEvent>) => (req: LlmRequest) =>
  sizeOf(req) / 3.5 + req.maxTokens > tokens ? failWith(new AppError("llm_context_too_long", "too large")) : then(req)

const session: SessionRef = { agent: "claude-code", sessionId: "s1", recordedAt: 0 }
const link = { agent: "claude-code", sessionId: "s1", edits: 1, shellMentions: 0, touches: [] } as FileSessionLink
/** History that exists only once the sessions are attached to the PR. */
function attachable(touched: string[], ask = "UNIQUE-ASK"): Sessions {
  return {
    discover: async () => ({ sessions: [], candidates: 0 }),
    fileMap: async (pr: PRRecord) => ({
      byFile: pr.sessions.length ? Object.fromEntries(touched.map((p) => [p, [link]])) : {},
      sessionHits: {},
    }),
    transcripts: async (pr: PRRecord) => pr.sessions.map((ref) => ({ ref, messages: [{ role: "user" as const, text: ask }] })),
  }
}
const attach = (h: H) => h.store.updatePR(h.prId, (p) => ({ ...p, sessions: [session], discoveredAt: 1 }))

describe("1: briefs and session discovery", () => {
  test("waits for discovery, then briefs with the history it attached", async () => {
    const found = gate()
    const h: H = harness({
      deps: {
        sessions: attachable(["a.ts"]),
        discovery: async () => {
          await found.wait
          attach(h)
        },
      },
    })
    await h.service.startBriefs({ prId: h.prId })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.calls).toHaveLength(0)
    found.open()
    await h.runtime.idle()
    expect(systemOf(h.calls[0]!) + promptOf(h.calls[0]!)).toContain("UNIQUE-ASK")
  })

  test("a discovery that hangs does not hang the briefs", async () => {
    const h = harness({ deps: { discovery: () => new Promise<void>(() => {}), discoveryTimeoutMs: 10 } })
    await open(h)
    expect(h.calls).toHaveLength(1)
  })

  test("briefs written without sessions are redone once, all of them, when the first session arrives", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")], deps: { sessions: attachable(["a.ts"]) } })
    await open(h)
    expect(briefCalls(h)).toHaveLength(2)
    await open(h)
    expect(briefCalls(h)).toHaveLength(2)
    attach(h)
    await open(h)
    expect(briefCalls(h).slice(2).map(fileInPrompt).sort()).toEqual(["a.ts", "b.ts"])
    expect(await h.service.getBriefs(h.prId)).toMatchObject({ status: "done", done: 2 })
    await open(h)
    h.store.updatePR(h.prId, (p) => ({ ...p, sessions: [...p.sessions, { ...session, sessionId: "s2" }] }))
    await open(h)
    expect(briefCalls(h)).toHaveLength(4)
  })

  test("briefs that had history are never redone for it", async () => {
    const h = harness({ deps: { sessions: attachable(["a.ts"]) } })
    attach(h)
    await open(h)
    h.store.updatePR(h.prId, (p) => ({ ...p, sessions: [...p.sessions, { ...session, sessionId: "s2" }] }))
    await open(h)
    expect(h.calls).toHaveLength(1)
  })

  test("a failed redo keeps the brief that was there", async () => {
    const h = harness({ deps: { sessions: attachable(["a.ts"]) } })
    await open(h)
    attach(h)
    h.llm.script = () => say("", "refusal")
    await open(h)
    expect(h.store.getBrief(h.prId, "a.ts")).toMatchObject({ title: "Change a value" })
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()
    await open(h)
    expect(briefCalls(h)).toHaveLength(2)
  })

  test("chunk briefs are redone the same way", async () => {
    const h = harness({ files: [prFile("big.ts", { additions: 1200, deletions: 0 })], deps: { sessions: attachable(["big.ts"]) } })
    h.gh.diffs["big.ts"] = diffText("big.ts", hunk(1, "-a", "+b"))
    const ask = () => h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: 0 })
    await ask()
    await ask()
    expect(h.calls).toHaveLength(1)
    attach(h)
    await ask()
    await ask()
    expect(h.calls).toHaveLength(2)
  })
})

describe("2: a failed diff download", () => {
  test("is reported, and stored briefs are kept", async () => {
    const h = harness({ deps: { diff: diffTools } })
    h.gh.diffs["a.ts"] = `diff --git a/a.ts b/a.ts\nindex 111..222 100644\n--- a/a.ts\n+++ b/a.ts\n${prFile("a.ts").patch}`
    await open(h)
    const before = h.store.getBrief(h.prId, "a.ts")
    h.deps.github.diffs = async () => {
      throw new AppError("network", "GitHub did not send the diff.")
    }
    await expect(h.service.startBriefs({ prId: h.prId })).rejects.toMatchObject({ code: "network" })
    await h.runtime.idle()
    expect(h.calls).toHaveLength(1)
    expect(h.store.getBrief(h.prId, "a.ts")).toEqual(before)
    expect(await h.service.getBriefs(h.prId)).toMatchObject({ status: "error", error: "GitHub did not send the diff." })
  })
})

const bigLog = Array.from({ length: 1900 }, (_, i) => `const a${i} = ${i} // ${"y".repeat(30)}`).join("\n")
const reads = (n: number) =>
  async function* (): AsyncGenerator<LlmEvent> {
    const calls = Array.from({ length: n }, (_, i) => ({
      type: "tool_call" as const,
      id: `t${i}`,
      name: "read_file",
      input: { path: "big.ts" },
    }))
    for (const c of calls) yield c
    yield { type: "done", stop: "tool_use", usage, assistant: { role: "assistant", content: calls } }
  }

describe("4: large tool results in chat", () => {
  for (const [tokens, n] of [
    [32_768, 1],
    [32_768, 2],
    [128_000, 12],
  ] as const) {
    test(`${n} large reads fit a ${tokens} token window`, async () => {
      const h = harness()
      h.store.models = window(tokens)
      h.gh.at["big.ts"] = bigLog
      h.llm.script = fitting(tokens, (req) => (req.messages.length > 1 ? say("ok") : reads(n)()))
      await h.service.send({ prId: h.prId, path: "a.ts", text: "q" })
      await h.runtime.idle()
      const last = (await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)!
      expect(last).toMatchObject({ status: "done", text: "ok" })
      const results = h.calls.at(-1)!.messages.at(-1)!.content
      expect(results).toHaveLength(n)
      for (const r of results) {
        if (r.type !== "tool_result") throw new Error("not a result")
        // One result, already clipped by the repo tool, fits that window whole.
        if (n > 1) expect(r.content).toContain("cut to fit")
        expect(r.content).toMatch(/\n<\/untrusted-[0-9a-f]+>$/)
      }
    })
  }

  test("a window the host did not state recovers from too long", async () => {
    const h = harness()
    h.gh.at["big.ts"] = bigLog
    h.llm.script = fitting(27_000, (req) => (req.messages.length > 1 ? say("ok") : reads(1)()))
    await h.service.send({ prId: h.prId, path: "a.ts", text: "q" })
    await h.runtime.idle()
    expect((await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)).toMatchObject({ status: "done", text: "ok" })
  })

  test("fitMessages shortens the newest results and keeps every pair", () => {
    const content = [0, 1].map((i) => ({ type: "tool_result" as const, id: `${i}`, content: "x".repeat(5000) }))
    const out = fitMessages(
      [],
      [
        { role: "user", content: [{ type: "text", text: "q" }] },
        { role: "assistant", content: [] },
        { role: "user", content },
      ],
      3000,
    )
    const results = out.at(-1)!.content
    expect(results.map((c) => (c.type === "tool_result" ? c.id : ""))).toEqual(["0", "1"])
    for (const c of results) expect(c.type === "tool_result" && c.content.length < 1600 && c.content.includes("cut to fit")).toBe(true)
  })
})

const longHistory = {
  discover: async () => ({ sessions: [], candidates: 0 }),
  fileMap: async () => ({ byFile: {}, sessionHits: {} }),
  transcripts: async () => [
    { ref: session, messages: Array.from({ length: 60 }, (_, i) => ({ role: "user" as const, text: `ask ${i} ${"words ".repeat(150)}` })) },
  ],
}
const bigFile = (lines: number, width = 50) =>
  prFile("a.ts", {
    patch: hunk(1, ...Array.from({ length: lines }, (_, i) => `+line ${i} ${"x".repeat(width)}`)),
    additions: lines,
    deletions: 0,
  })

describe("5: briefs and the context window", () => {
  for (const tokens of [16_384, 32_768, 65_536]) {
    test(`a large diff fits a ${tokens} token window at once`, async () => {
      const h = harness({ files: [bigFile(900)], deps: { diff: diffTools, sessions: longHistory } })
      h.store.models = window(tokens)
      h.llm.script = fitting(tokens, () => say(reply()))
      await open(h)
      expect(h.calls).toHaveLength(1)
      expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()
    })
  }

  test("too long is retried once, smaller", async () => {
    const h = harness({ files: [bigFile(900)], deps: { diff: diffTools, sessions: longHistory } })
    h.llm.script = () => (h.calls.length === 1 ? failWith(new AppError("llm_context_too_long", "too large")) : say(reply()))
    await open(h)
    expect(h.calls).toHaveLength(2)
    expect(sizeOf(h.calls[1]!)).toBeLessThan(sizeOf(h.calls[0]!) * 0.7)
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()
  })

  test("a brief that cannot fit records why and is not tried on every open", async () => {
    const h = harness({ script: () => failWith(new AppError("llm_context_too_long", "too large")) })
    await open(h)
    expect(h.calls).toHaveLength(3)
    expect(h.store.getBrief(h.prId, "a.ts")!.error).toContain("too large for the model")
    await open(h)
    expect(h.calls).toHaveLength(3)
    await open(h, true)
    expect(h.calls).toHaveLength(6)
  })

  for (const [what, change] of [
    ["another model", (h: H) => (h.store.settings = { ...h.store.settings, reviewerModel: { connectionId: "c", modelId: "bigger" } })],
    ["another address", (h: H) => (h.llm.baseUrl = "http://other.test/v1")],
    ["a window the host now states", (h: H) => (h.store.models = window(200_000))],
    [
      "another token setting",
      (h: H) => (h.store.settings = { ...h.store.settings, prereview: { ...h.store.settings.prereview, maxBriefTokens: 4000 } }),
    ],
  ] as const) {
    test(`it is tried again with ${what}`, async () => {
      const h = harness({ script: () => failWith(new AppError("llm_context_too_long", "too large")) })
      await open(h)
      const before = h.calls.length
      change(h)
      h.llm.script = () => say(reply())
      await open(h)
      expect(h.calls).toHaveLength(before + 1)
      expect(h.store.getBrief(h.prId, "a.ts")!.error).toBeUndefined()
    })
  }

  for (const tokens of [8_192, 16_384]) {
    test(`D: a ${tokens} token window the host does not state still gets briefs`, async () => {
      const h = harness({
        files: [prFile("small.ts"), { ...bigFile(900), path: "big.ts" }],
        deps: { diff: diffTools, sessions: longHistory },
      })
      h.llm.script = fitting(tokens, () => say(reply()))
      await open(h)
      for (const name of ["small.ts", "big.ts"]) expect(h.store.getBrief(h.prId, name)!.error).toBeUndefined()
      // Half size is enough for some windows; the smallest one needs the last attempt.
      expect(Math.min(...h.calls.map((c) => c.maxTokens))).toBe(tokens === 8_192 ? 2000 : 8000)
    })
  }

  test("a chunk that cannot fit is not tried again either", async () => {
    const h = harness({
      files: [prFile("big.ts", { additions: 1200, deletions: 0 })],
      script: () => failWith(new AppError("llm_context_too_long", "too large")),
    })
    h.gh.diffs["big.ts"] = diffText("big.ts", hunk(1, "-a", "+b"))
    const ask = () => h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: 0 })
    for (let i = 0; i < 3; i++) await expect(ask()).rejects.toMatchObject({ code: "llm_context_too_long" })
    expect(h.calls).toHaveLength(3)
    h.llm.baseUrl = "http://other.test/v1"
    h.llm.script = () => say(reply())
    expect((await ask()).brief.title).toBe("Change a value")
  })
})

describe("7: a diff the model only saw part of", () => {
  const everything = () => say(reply({ steps: [{ title: "all", note: "n", rows: [[0, 5000]] }] }))
  const shownRows = (req: LlmRequest) => [...promptOf(req).matchAll(/^(\d+)\| /gm)].map((m) => Number(m[1]))

  test("steps stop at the last row shown, the rest is 'Remaining changes', and a concern says so", async () => {
    const h = harness({ files: [bigFile(900, 100)], deps: { diff: diffTools }, script: everything })
    await open(h)
    const last = shownRows(h.calls[0]!).at(-1)!
    const brief = h.store.getBrief(h.prId, "a.ts")!
    expect(last).toBeLessThan(900)
    expect(brief.steps.map((s) => s.title)).toEqual(["all", "Remaining changes"])
    expect(brief.steps[0]!.rows.at(-1)![1]).toBe(last)
    expect(brief.steps[1]!.rows[0]![0]).toBe(last + 1)
    expect(brief.concerns.join(" ")).toMatch(/The model saw only the first \d+ of \d+ lines of this diff\./)
  })

  test("the same for a chunk", async () => {
    const big = bigFile(900, 100)
    const h = harness({ files: [{ ...big, path: "big.ts", additions: 1200 }], script: everything })
    h.gh.diffs["big.ts"] = diffText("big.ts", big.patch!)
    const { brief } = await h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: 0 })
    expect(brief.steps.map((s) => s.title)).toEqual(["all", "Remaining changes"])
    expect(brief.concerns.join(" ")).toContain("lines of this diff")
  })
})

describe("9: history in chat", () => {
  test("is loaded once per answer, however often the context is resized", async () => {
    let loads = 0
    const h = harness({ deps: { sessions: { ...longHistory, transcripts: async () => (loads++, longHistory.transcripts()) } } })
    h.store.models = window(8000)
    await h.service.send({ prId: h.prId, path: "a.ts", text: "q" })
    await h.runtime.idle()
    expect(loads).toBe(1)
  })
})

describe("13: identical chunks", () => {
  test("the requested one comes back with its own index and rows", async () => {
    const h = harness({ files: [prFile("big.ts", { additions: 1200, deletions: 0 })] })
    h.gh.diffs["big.ts"] = diffText("big.ts", hunk(1, "-a", "+b"), hunk(100, "-a", "+b"))
    const { brief } = await h.service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: 1 })
    await h.runtime.idle()
    expect(brief.chunkIndex).toBe(1)
    expect(brief.steps[0]!.rows[0]![0]).toBeGreaterThan(4)
    expect(h.of<any>("brief.updated").map((e) => e.brief.chunkIndex)).toContain(1)
  })
})

describe("C: third-party text", () => {
  const theirs = ["A description", "please change the value", "- b.ts (modified"]
  const marks = (req: LlmRequest) =>
    [...req.system, ...req.messages.flatMap((m) => m.content)].filter((c) => "cache" in c && c.cache).length

  test("is not in a brief's system prompt, and leads the user message as a cacheable block", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")] })
    await open(h)
    const [one, two] = h.calls as [LlmRequest, LlmRequest]
    expect(one.system).toEqual(two.system)
    const first = one.messages[0]!.content[0]!
    expect(first).toMatchObject({ type: "text", cache: true })
    expect(first).toEqual(two.messages[0]!.content[0]!)
    for (const part of theirs) {
      expect(systemOf(one)).not.toContain(part)
      expect(first.type === "text" && first.text).toContain(part)
    }
    expect(first.type === "text" && first.text).toMatch(/<untrusted-[0-9a-f]+ kind="file list">/)
    expect(fileInPrompt(one)).not.toBe(fileInPrompt(two))
    expect(marks(one)).toBeLessThanOrEqual(4)
  })

  test("is not in chat's system prompt either, on any turn", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")] })
    for (const text of ["q1", "q2"]) {
      await h.service.send({ prId: h.prId, path: "a.ts", text })
      await h.runtime.idle()
    }
    for (const req of h.calls) {
      for (const part of [...theirs, "+new"]) {
        expect(systemOf(req)).not.toContain(part)
        expect(promptOf(req)).toContain(part)
      }
      expect(systemOf(req)).not.toMatch(/<untrusted-[0-9a-f]{16}/)
      expect(req.messages[0]!.content.slice(0, 2)).toMatchObject([{ cache: true }, { cache: true }])
      expect(marks(req)).toBeLessThanOrEqual(4)
    }
    expect(h.calls[1]!.messages.at(-1)!.content.at(-1)).toMatchObject({ text: "q2" })
  })
})

describe("F: the overview of a large file", () => {
  test("says when it only saw excerpts", async () => {
    const overview = async (lines: number) => {
      const patch = bigFile(lines, 100).patch!
      const h = harness({ files: [prFile("big.ts", { patch, additions: 1200, deletions: 0 })] })
      h.gh.diffs["big.ts"] = diffText("big.ts", patch)
      await open(h)
      return { brief: h.store.getBrief(h.prId, "big.ts")!, shown: [...promptOf(h.calls[0]!).matchAll(/^\+line \d+ x{100}$/gm)].length }
    }
    const long = await overview(900)
    expect(long.brief.concerns).toEqual([`The model saw only ${long.shown} of 900 changed lines of this diff.`])
    expect((await overview(50)).brief.concerns).toEqual([])
  })
})

describe("14: chat.list while an answer streams", () => {
  test("list plus the deltas after it is the message exactly once, at any moment", async () => {
    const words = Array.from({ length: 30 }, (_, i) => `w${i} `)
    // Never flushes by itself: the text stays buffered until something else flushes it.
    const bus = new CoreEventBus(undefined, 1_000_000)
    const seen: { event: EventName; payload: any }[] = []
    bus.subscribe((event, payload) => void seen.push({ event, payload }))
    // The stream only moves as far as the test lets it, so nothing depends on how fast this machine is.
    let allowed = 0
    let produced = 0
    const h = harness({
      deps: { events: bus },
      script: async function* () {
        for (const w of words) {
          await until(() => allowed > produced)
          produced++
          yield { type: "text", delta: w }
        }
        yield* say("")
      },
    })
    await h.service.send({ prId: h.prId, path: "a.ts", text: "q" })
    const snapshots: { text: string; from: number; id: string }[] = []
    for (const upTo of [0, 1, 4, 5, 12, 13, 29]) {
      allowed = upTo
      await until(() => produced === upTo)
      await new Promise((r) => setTimeout(r, 1))
      const answer = (await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)!
      expect(answer.text).toBe(words.slice(0, upTo).join(""))
      snapshots.push({ text: answer.text, from: seen.length, id: answer.id })
    }
    allowed = words.length
    await h.runtime.idle()
    bus.flush()
    for (const s of snapshots) {
      // As a UI would: the list, then every later event in order. Each state is a prefix of the answer.
      let view = s.text
      for (const e of seen.slice(s.from)) {
        if (e.event === "chat.delta" && e.payload.messageId === s.id) view += e.payload.delta
        else if (e.event === "chat.updated" && e.payload.message.id === s.id) view = e.payload.message.text
        else continue
        expect(words.join("").startsWith(view)).toBe(true)
      }
      expect(view).toBe(words.join(""))
    }
  })
})

describe("15: an answer cut off at the token limit", () => {
  test("says so in plain words and is replayed as ordinary text that the model knows was cut", async () => {
    const h = harness({ script: () => say("The first half ", "max_tokens") })
    await h.service.send({ prId: h.prId, path: "a.ts", text: "Why?" })
    await h.runtime.idle()
    const answer = (await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)!
    expect(answer).toMatchObject({ status: "done", text: "The first half " })
    expect(answer.error).toMatch(/^The answer was cut off because .*\. .*continue.*\.$/)
    h.llm.script = () => say("the rest")
    await h.service.send({ prId: h.prId, path: "a.ts", text: "continue" })
    await h.runtime.idle()
    const sent = h.calls[1]!.messages
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    expect(sent[1]!.content).toEqual([{ type: "text", text: "The first half\n\n[This answer was cut off at the token limit.]" }])
  })

  test("with nothing written it still says so, and the next question is sent on its own turn", async () => {
    const h = harness({ script: () => say("", "max_tokens") })
    await h.service.send({ prId: h.prId, path: "a.ts", text: "Why?" })
    await h.runtime.idle()
    expect((await h.service.listMessages({ prId: h.prId, path: "a.ts" })).messages.at(-1)!.error).toContain("before writing an answer")
    h.llm.script = () => say("ok")
    await h.service.send({ prId: h.prId, path: "a.ts", text: "Again?" })
    await h.runtime.idle()
    expect(h.calls[1]!.messages.map((m) => m.role)).toEqual(["user"])
  })
})

test("a wait longer than a minute is reported, not cut short and tried again", async () => {
  const { withBackoff } = await import("../../src/review/llm-call.ts")
  const { AppError } = await import("@meatfirewall/shared")
  let calls = 0
  const waits: number[] = []
  const ask = (ms: number) =>
    withBackoff(
      async () => {
        calls++
        throw new AppError("llm_rate_limit", "slow", { retryAfterMs: ms })
      },
      new AbortController().signal,
      async (w) => void waits.push(w),
    )
  await expect(ask(120_000)).rejects.toMatchObject({ code: "llm_rate_limit" })
  expect([calls, waits]).toEqual([1, []])
  await expect(ask(5_000)).rejects.toMatchObject({ code: "llm_rate_limit" })
  expect(waits).toEqual([5_000, 5_000])
})
