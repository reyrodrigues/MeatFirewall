/** Which files a model may take out of a review, and which it may not. */
import { describe, expect, test } from "bun:test"
import type { Brief, PRDetails, PRRecord, WrittenContext } from "@meatfirewall/shared"
import { mustLook, triage } from "../../src/review/triage.ts"
import { saveWritten, writtenKey } from "../../src/review/written.ts"
import { diffText, hunk, MemoryStore, prFile } from "./fakes.ts"

const diff = diffText("a.ts", hunk(1, " keep", "-old", "+new"))
const pr = { id: "p", sessions: [] } as unknown as PRRecord
const details = { headSha: "h", title: "t", body: "b" } as PRDetails

function reason(
  opts: {
    brief?: Partial<Brief> | null
    context?: Partial<WrittenContext>
    store?: (s: MemoryStore) => void
    pr?: PRRecord
    details?: PRDetails | null
  } = {},
) {
  const store = new MemoryStore()
  store.putPR(pr)
  const context: WrittenContext = {
    summary: "s",
    goals: [],
    unannounced: [],
    unsupported: [],
    questions: [],
    files: {},
    order: ["a.ts"],
    skip: { "a.ts": "Only import order" },
    commits: 1,
    model: "m",
    createdAt: 1,
    ...opts.context,
  }
  saveWritten(store, "p", writtenKey({ details, files: [], diffs: {} }), context)
  if (opts.brief !== null)
    store.putBrief("p", {
      v: 2,
      path: "a.ts",
      lowTouch: false,
      severity: 1,
      title: "t",
      what: "",
      why: "",
      intent: "matches",
      concerns: [],
      steps: [],
      sessions: [],
      diffHash: "x",
      origin: "local",
      createdAt: 1,
      ...opts.brief,
    })
  opts.store?.(store)
  return triage(
    store as unknown as Parameters<typeof triage>[0],
    opts.pr ?? pr,
    opts.details === null ? undefined : (opts.details ?? details),
  ).skipReason(prFile("a.ts"), diff, "x")
}

describe("a file named for skipping", () => {
  test("is left out when its brief finds nothing either", () => expect(reason()).toBe("Only import order, says your model"))

  test("stays without a current brief that agrees", () => {
    for (const brief of [
      null,
      { diffHash: "older" },
      { error: "failed" },
      { severity: 3 },
      { concerns: ["look here"] },
      { intent: "unexplained" },
      { intent: "partial" },
    ] as const)
      expect(reason({ brief: brief as Partial<Brief> | null })).toBeUndefined()
  })

  test("stays when the context itself doubts it, or the person decided on it", () => {
    expect(reason({ context: { unannounced: ["a.ts drops the timeout"] } })).toBeUndefined()
    expect(
      reason({ store: (s) => (s.states = [{ path: "a.ts", reviewed: false, verdict: { verdict: "changes", at: 1, diffHash: "x" } }]) }),
    ).toBeUndefined()
  })

  test("stays when the pull request has moved on, is unknown, or has real context", () => {
    expect(reason({ details: { ...details, headSha: "next" } })).toBeUndefined()
    expect(reason({ details: null })).toBeUndefined()
    expect(reason({ pr: { ...pr, sessions: [{ agent: "claude-code", sessionId: "s", recordedAt: 0 }] } })).toBeUndefined()
    expect(reason({ store: (s) => (s.getRemoteContext = () => ({ url: "u", author: "x", updatedAt: "", context: {} })) })).toBeUndefined()
  })
})

describe("files a person always has to look at", () => {
  test.each([
    ".github/workflows/ci.yml",
    "package.json",
    "web/bun.lock",
    "go.sum",
    "Dockerfile",
    "db/migrations/1.py",
    "x.sql",
    "run.sh",
    "vite.config.ts",
    ".env.example",
    "CODEOWNERS",
    "CLAUDE.md",
  ])("%s", (path) => expect(mustLook(prFile(path), diff)).toBe(true))

  test("no diff, deleted, made executable, hidden characters, lines too long to have been read", () => {
    expect(mustLook(prFile("a.ts"), undefined)).toBe(true)
    expect(mustLook(prFile("a.ts", { status: "removed" }), diff)).toBe(true)
    expect(mustLook(prFile("a.ts"), `old mode 100644\nnew mode 100755\n${diff}`)).toBe(true)
    expect(mustLook(prFile("a.ts"), `${diff}\u202e`)).toBe(true)
    expect(mustLook(prFile("a.ts"), `${diff}\n+${"x".repeat(3000)}`)).toBe(true)
    expect(mustLook(prFile("moved.ts", { previousPath: ".github/x.ts" }), diff)).toBe(true)
  })

  test("not ordinary code", () => {
    for (const path of ["src/a.ts", "src/__generated__/api.ts", "a.snap", "docs/guide.md"]) expect(mustLook(prFile(path), diff)).toBe(false)
  })
})
