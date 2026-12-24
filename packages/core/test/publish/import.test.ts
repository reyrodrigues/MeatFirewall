import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { MARKER, renderContextComment, type ReviewContext } from "../../src/publish/format.ts"
import { parseContextComment } from "../../src/publish/import.ts"
import { World } from "./fakes.ts"

const wrap = (payload: string) => `${MARKER}\n\n\`\`\`meatfirewall-context\n${payload}\n\`\`\`\n`
const minimal = { v: 1, tool: "meatfirewall", pr: "https://github.com/acme/app/pull/7", sessions: [], files: {}, qa: [] }

const reviewer = () => {
  const w = new World()
  w.addFile("src/a.ts", "+hello")
  w.github.login = "reviewer"
  return w
}
const context = (w: World, over: Partial<ReviewContext> = {}): ReviewContext => ({
  ...(minimal as unknown as ReviewContext),
  createdAt: 1,
  note: "All good",
  sessions: [{ agent: "claude-code", id: "11111111-2222", asks: ["Add a greeting"], editedFiles: 1 }],
  files: {
    "src/a.ts": {
      hash: w.hash("src/a.ts"),
      severity: 2,
      title: "Greets",
      why: "asked",
      intent: "matches",
      concerns: [],
      steps: [{ index: 0, note: "the hello" }],
      edits: [{ s: "11111111", op: "edit", prompt: "greet" }],
    },
  },
  qa: [{ q: "ok?", a: "yes" }],
  ...over,
})
const body = (c: ReviewContext) => renderContextComment(c).body

describe("import", () => {
  test("reads the author's comment; reuses a brief only while the diff matches", async () => {
    const w = reviewer()
    w.github.addComment("author", body(context(w)))
    expect(await w.remote.importContext("acme-app-7")).toMatchObject({ author: "author", files: 1, sessions: 1, reusedBriefs: 1 })
    const brief = w.remote.brief("acme-app-7", "src/a.ts", w.hash("src/a.ts"))!
    expect(brief).toMatchObject({ origin: "imported", importedFrom: "author", severity: 2, sessions: ["11111111"] })
    // The plugin's hunk number became the rows of that hunk.
    expect(brief.steps).toEqual([{ title: "Change 1", note: "the hello", rows: [[3, 4]] }])
    expect(w.remote.brief("acme-app-7", "src/a.ts", "other")).toBeUndefined()
    expect(w.remote.fileHistory("acme-app-7", "src/a.ts")).toContain('instruction: "greet"')
    expect(w.remote.digest("acme-app-7")).toContain("All good")
    expect(w.remote.asks("acme-app-7")).toContain("Add a greeting")
    expect(w.remote.fileHistory("acme-app-7", "constructor")).toBeUndefined()
  })

  test("ignores comments from anyone but the PR author", async () => {
    const w = reviewer()
    w.github.addComment("stranger", body(context(w)), "2027-01-01T00:00:00Z")
    w.github.addComment("reviewer", body(context(w)), "2027-01-01T00:00:00Z")
    expect(await w.remote.importContext("acme-app-7")).toBeNull()
    expect(w.store.remote).toBeUndefined()
    w.github.addComment("author", body(context(w, { note: "real" })))
    await w.remote.importContext("acme-app-7")
    expect(w.remote.digest("acme-app-7")).toContain("real")
  })

  test("ignores a context for another PR, and your own PR", async () => {
    const w = reviewer()
    w.github.addComment("author", body(context(w, { pr: "https://github.com/acme/app/pull/8" })))
    expect(await w.remote.importContext("acme-app-7")).toBeNull()
    w.github.login = "author"
    expect(await w.remote.importContext("acme-app-7")).toBeNull()
  })

  test("zip bombs and oversized comments", () => {
    const bomb = gzipSync(JSON.stringify({ ...minimal, note: "a".repeat(20_000_000) })).toString("base64")
    expect(bomb.length).toBeLessThan(64_000)
    expect(parseContextComment(wrap(`gz:${bomb}`))).toBeUndefined()
    expect(parseContextComment(wrap(JSON.stringify({ ...minimal, note: "a".repeat(200_000) })))).toBeUndefined()
  })

  test("garbage is refused without throwing", () => {
    for (const payload of [
      "",
      "nonsense",
      "gz:%%%",
      "null",
      "[]",
      "{}",
      '{"v":2,"tool":"meatfirewall"}',
      "[".repeat(100_000),
      JSON.stringify({ ...minimal, files: [] }),
    ])
      expect(parseContextComment(wrap(payload))).toBeUndefined()
    expect(parseContextComment(`quoting ${wrap(JSON.stringify(minimal))}`)).toBeUndefined()
    expect(parseContextComment(wrap(JSON.stringify(minimal)).replace(/\n/g, "\r\n"))).toBeDefined()
  })

  test("prototype pollution and wrong types", () => {
    const hostile = `{"v":1,"tool":"meatfirewall","pr":"x","__proto__":{"polluted":1},"files":{"__proto__":{"hash":"h","polluted":1},"ok":{"hash":"h","severity":99,"title":{"a":1},"__proto__":{"polluted":1}},"bad":5},"sessions":[{"agent":1},null],"qa":"no"}`
    const c = parseContextComment(wrap(hostile))!
    expect(({} as { polluted?: number }).polluted).toBeUndefined()
    expect(Object.keys(c.files)).toEqual(["ok"])
    expect(c.files.ok).toEqual({ hash: "h" })
    expect(c.sessions).toEqual([])
    expect(c.qa).toEqual([])
  })

  test("a stored row that is not a context is ignored", () => {
    const w = reviewer()
    w.store.remote = { url: "u", author: "author", updatedAt: "", context: { junk: true } }
    expect(w.remote.digest("acme-app-7")).toBeUndefined()
  })

  test("caches validated context per PR and invalidates on importContext", async () => {
    const w = reviewer()
    w.github.addComment("author", body(context(w, { note: "first" })))
    await w.remote.importContext("acme-app-7")
    let reads = 0
    const orig = w.store.getRemoteContext.bind(w.store)
    w.store.getRemoteContext = () => {
      reads++
      return orig()
    }
    expect(w.remote.brief("acme-app-7", "src/a.ts", w.hash("src/a.ts"))).toBeDefined()
    expect(w.remote.fileHistory("acme-app-7", "src/a.ts")).toContain("greet")
    expect(w.remote.digest("acme-app-7")).toContain("first")
    expect(w.remote.asks("acme-app-7")).toContain("Add a greeting")
    expect(w.remote.forReviewer("acme-app-7")?.note).toBe("first")
    expect(reads).toBe(1)

    w.github.addComment("author", body(context(w, { note: "second" })), "2027-01-02T00:00:00Z")
    await w.remote.importContext("acme-app-7")
    expect(w.remote.digest("acme-app-7")).toContain("second")
    expect(reads).toBe(2)
  })
})
