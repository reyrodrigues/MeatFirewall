import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { FileSessionLink, FileTouch, PRFile, PRRecord, SessionRef, TranscriptMessage } from "@meatfirewall/shared"
import type { SessionTranscript, ToolRunner } from "../ports.ts"

const SRC_DIR = path.resolve(import.meta.dir, "../../../../src")
const legacyAg = (await import(path.join(SRC_DIR, "antigravity.ts"))) as {
  decodeArg(value: unknown): unknown
  parseAntigravityTranscript(file: string, subagent?: string, parentId?: string): Promise<{ messages: TranscriptMessage[]; touches: FileTouch[] }>
}
const legacyTouches = (await import(path.join(SRC_DIR, "touches.ts"))) as {
  touchesFromTool(name: string, input: unknown, base: Omit<FileTouch, "path" | "op" | "tool">): FileTouch[]
  claudeTouches(ref: SessionRef): Promise<FileTouch[]>
  opencodeTouches(messages: readonly unknown[], subagent?: string): FileTouch[]
  renderFileHistory(
    filePath: string,
    links: FileSessionLink[],
    scope?: { label: string; lines: { added: Set<string>; removed: Set<string> } },
  ): string
}
const legacyTranscripts = (await import(path.join(SRC_DIR, "transcripts.ts"))) as {
  normalizeClaudeTranscript(transcriptPath: string): Promise<TranscriptMessage[]>
  normalizeOpencodeMessages(messages: readonly unknown[]): TranscriptMessage[]
  toolSummary(name: string, input: unknown): string
  buildDigest(transcripts: SessionTranscript[], sessionHits?: Record<string, number>): string
}
import {
  antigravityChildren,
  antigravityMessages,
  antigravityTouches,
  buildDigest,
  changedLines,
  claudeTouches,
  createSessions,
  decodeArg,
  mapTouchesToFiles,
  normalizeClaudeTranscript,
  normalizeOpencodeMessages,
  opencodeTouches,
  parseAntigravityTranscript,
  parseOpencodeExport,
  renderFileHistory,
  toolSummary,
  touchesFromTool,
  type TouchStore,
} from "./index.ts"

const FIXTURES_DIR = path.resolve(import.meta.dir, "../../../../fixtures/1C")

let tempRoot = ""
let prevMfHome: string | undefined

function makeTouchStore(): TouchStore & { gets: number; puts: number } {
  const map = new Map<string, { sig: string; touches: FileTouch[] }>()
  return {
    gets: 0,
    puts: 0,
    getTouches(ref) {
      this.gets++
      return map.get(`${ref.agent}:${ref.sessionId}`)
    },
    putTouches(ref, value) {
      this.puts++
      map.set(`${ref.agent}:${ref.sessionId}`, value)
    },
  }
}

function makeGitToolRunner(roots: Record<string, string>): ToolRunner {
  return {
    async resolve(tool) {
      return tool === "git" ? "/usr/bin/git" : undefined
    },
    reset() {},
    async run(tool, args, opts) {
      if (tool === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        const cwd = opts?.cwd ?? ""
        for (const [prefix, root] of Object.entries(roots)) {
          if (cwd === prefix || cwd.startsWith(`${prefix}/`)) return { stdout: `${root}\n`, stderr: "" }
        }
        throw new Error("not a git repository")
      }
      throw new Error(`unexpected tool: ${tool} ${args.join(" ")}`)
    },
  }
}

beforeAll(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "mf-1c-tt-"))
  prevMfHome = process.env.MEATFIREWALL_HOME
  // Ensure legacy src/ modules NEVER touch ~/.local/share/meatfirewall or ~/.meatfirewall.
  process.env.MEATFIREWALL_HOME = path.join(tempRoot, "mf-home")
})

afterAll(() => {
  if (prevMfHome === undefined) delete process.env.MEATFIREWALL_HOME
  else process.env.MEATFIREWALL_HOME = prevMfHome
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
})

describe("transcripts and touches parity with legacy src/", () => {
  test("Claude Code transcript + subagent + failed edit dropped", async () => {
    const claudePath = path.join(FIXTURES_DIR, "claude-session.jsonl")
    const ref: SessionRef = {
      agent: "claude-code",
      sessionId: "claude-session",
      transcriptPath: claudePath,
      cwd: "/repo",
      recordedAt: 1766228400000,
    }

    const legacyMsgs = await legacyTranscripts.normalizeClaudeTranscript(claudePath)
    const modernMsgs = await normalizeClaudeTranscript(claudePath)
    expect(modernMsgs).toEqual(legacyMsgs)
    // Sidechain entry must be omitted from main transcript messages
    expect(modernMsgs.some((m) => m.text.includes("Sidechain note"))).toBe(false)

    const store = makeTouchStore()
    const legacyT = await legacyTouches.claudeTouches(ref)
    const modernT = await claudeTouches(ref, store)
    expect(modernT).toEqual(legacyT)
    expect(store.puts).toBe(1)

    // Failed edits (tu-fail and sub-fail) must be dropped
    expect(modernT.some((t) => t.path.includes("dropped.ts"))).toBe(false)
    expect(modernT.some((t) => t.change?.includes("NONEXISTENT"))).toBe(false)

    // Subagent edit must be included with subagent label "worker1"
    const subTouch = modernT.find((t) => t.path.endsWith("src/auth.test.ts"))
    expect(subTouch?.subagent).toBe("worker1")

    // Shell edit must capture git mv and ignore read-only sed -n and ls
    const shellTouch = modernT.find((t) => t.op === "shell")
    expect(shellTouch?.command).toBe("git mv src/old.ts src/new.ts")
    expect(shellTouch?.targets).toEqual(["mv", "src/old.ts", "src/new.ts"])

    // Second call hits Store cache without re-writing
    const cachedT = await claudeTouches(ref, store)
    expect(cachedT).toEqual(modernT)
    expect(store.puts).toBe(1)
  })

  test("OpenCode messages and touches match legacy src/ and drop failed edits", () => {
    const raw = readFileSync(path.join(FIXTURES_DIR, "opencode-export.json"), "utf8")
    const parsed = parseOpencodeExport(raw)
    expect(parsed).toBeDefined()
    expect(parsed!.info?.id).toBe("ses_fixture_001")
    expect(parsed!.info?.time?.updated).toBe(1766229000000)

    const legacyMsgs = legacyTranscripts.normalizeOpencodeMessages(parsed!.messages)
    const modernMsgs = normalizeOpencodeMessages(parsed!.messages)
    expect(modernMsgs).toEqual(legacyMsgs)
    expect(modernMsgs).toHaveLength(3)

    const legacyT = legacyTouches.opencodeTouches(parsed!.messages)
    const modernT = opencodeTouches(parsed!.messages)
    expect(modernT).toEqual(legacyT)
    // Error edit dropped; write + apply_patch kept
    expect(modernT).toHaveLength(2)
    expect(modernT[0]?.op).toBe("write")
    expect(modernT[1]?.op).toBe("edit")
  })

  test("Antigravity transcript, decodeArg, subagents via bun:sqlite WAL DB, and failed edits dropped", async () => {
    expect(decodeArg('"hello"')).toBe(legacyAg.decodeArg('"hello"'))
    expect(decodeArg('{"a":1}')).toEqual(legacyAg.decodeArg('{"a":1}'))
    expect(decodeArg("true")).toBe(legacyAg.decodeArg("true"))
    expect(decodeArg("false")).toBe(legacyAg.decodeArg("false"))

    const mainFile = path.join(FIXTURES_DIR, "antigravity-main.jsonl")
    const legacyParsed = await legacyAg.parseAntigravityTranscript(mainFile)
    const modernParsed = await parseAntigravityTranscript(mainFile)
    expect(modernParsed).toEqual(legacyParsed)
    // Failed edit_file dropped; edit_file + biome shell kept
    expect(modernParsed.touches).toHaveLength(2)
    expect(modernParsed.touches[0]?.tool).toBe("edit_file")
    expect(modernParsed.touches[1]?.tool).toBe("run_command")

    // Build a synthetic homeDir with ~/.gemini/antigravity/conversation_summaries.db in WAL mode
    const fakeHome = path.join(tempRoot, "ag-home")
    const parentId = "conv_parent_12345678"
    const childId = "conv_child_87654321"
    const parentLogDir = path.join(fakeHome, ".gemini", "antigravity", "brain", parentId, ".system_generated", "logs")
    const childLogDir = path.join(fakeHome, ".gemini", "antigravity", "brain", childId, ".system_generated", "logs")
    mkdirSync(parentLogDir, { recursive: true })
    mkdirSync(childLogDir, { recursive: true })
    cpSync(mainFile, path.join(parentLogDir, "transcript.jsonl"))
    cpSync(path.join(FIXTURES_DIR, "antigravity-child.jsonl"), path.join(childLogDir, "transcript.jsonl"))

    const dbPath = path.join(fakeHome, ".gemini", "antigravity", "conversation_summaries.db")
    const db = new Database(dbPath)
    db.exec("PRAGMA journal_mode = WAL;")
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT DEFAULT '',
        title TEXT,
        agent_name TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT,
        parent_id TEXT
      );
    `)
    db.query(
      "INSERT INTO conversation_summaries VALUES (?, '', 'Main task', '', '[\"file:///repo\"]', '2026-12-20 11:00:00')",
    ).run(parentId)
    db.query(
      "INSERT INTO conversation_summaries VALUES (?, ?, 'Helper worker', 'helper', '[\"file:///repo\"]', '2026-12-20 11:00:30')",
    ).run(childId, parentId)
    // Leave DB open in WAL mode while reading read-only to prove WAL safety
    try {
      const children = antigravityChildren(parentId, fakeHome)
      expect(children).toHaveLength(1)
      expect(children[0]?.id).toBe(childId)
      expect(children[0]?.agentName).toBe("helper")

      const ref: SessionRef = { agent: "antigravity", sessionId: parentId, cwd: "/repo", recordedAt: 1766232000000 }
      const store = makeTouchStore()
      const touches = await antigravityTouches(ref, store, fakeHome)
      expect(touches).toHaveLength(3)
      const childTouch = touches.find((t) => t.path.endsWith("src/helpers.ts"))
      expect(childTouch?.subagent).toBe("@helper (conv_chi)")
      expect(childTouch?.prompt).toContain("Add helper utilities in src/helpers.ts")

      const msgs = await antigravityMessages(ref, fakeHome)
      expect(msgs).toHaveLength(3)
    } finally {
      db.close()
    }
  })

  test("shell edits: inline python/node scripts, cd chains, redirects, formatters, non-mutating ignored", () => {
    const commands = [
      `cd packages/a && python3 -c "open('src/gen.ts', 'w').write('x')"`,
      `echo "hi" > src/out.txt && cat src/read-only.ts`,
      `git status && grep foo src/bar.ts`,
      `sed -i '' 's/a/b/g' src/sed-target.ts`,
    ]
    for (const command of commands) {
      const legacy = legacyTouches.touchesFromTool("Bash", { command }, { timestamp: 100 })
      const modern = touchesFromTool("Bash", { command }, { timestamp: 100 })
      expect(modern).toEqual(legacy)
    }
    expect(touchesFromTool("Bash", { command: "git status && grep foo src/bar.ts" }, {})).toEqual([])
    expect(toolSummary("Edit", { file_path: "src/a.ts" })).toBe(legacyTranscripts.toolSummary("Edit", { file_path: "src/a.ts" }))
  })

  test("mapTouchesToFiles handles renames, worktrees, deleted worktrees, and shell folder moves", async () => {
    const pr: PRRecord = {
      id: "acme-widget-42",
      url: "https://github.com/acme/widget/pull/42",
      owner: "acme",
      repo: "widget",
      number: 42,
      agent: "claude-code",
      directory: "/repo",
      sessions: [],
      createdAt: 1,
      updatedAt: 1,
    }
    const files: PRFile[] = [
      { path: "src/auth.ts", status: "modified", additions: 1, deletions: 1 },
      { path: "src/new.ts", previousPath: "src/old.ts", status: "renamed", additions: 0, deletions: 0 },
      { path: "src/sub/deep.ts", status: "modified", additions: 2, deletions: 0 },
    ]
    const refWorktree: SessionRef = {
      agent: "claude-code",
      sessionId: "s-wt",
      cwd: "/deleted-worktree/wt1",
      recordedAt: 10,
    }
    const touches: FileTouch[] = [
      // Edited in a deleted worktree -> resolved via suffix match
      { path: "/deleted-worktree/wt1/src/auth.ts", op: "edit", tool: "Edit", timestamp: 100 },
      // Touched via previousPath -> aliased to src/new.ts
      { path: "/repo/src/old.ts", op: "edit", tool: "Edit", timestamp: 200 },
      // Shell command targeting parent folder src/sub -> matches src/sub/deep.ts
      { path: "", op: "shell", tool: "Bash", command: "prettier --write src/sub", targets: ["src/sub"], cwd: "/repo", timestamp: 300 },
    ]

    const tools = makeGitToolRunner({ "/repo": "/repo" })
    const map = await mapTouchesToFiles(tools, pr, files, [{ ref: refWorktree, touches }])
    expect(Object.keys(map.byFile).sort()).toEqual(["src/auth.ts", "src/new.ts", "src/sub/deep.ts"])
    expect(map.sessionHits["claude-code:s-wt"]).toBe(3)
    expect(map.byFile["src/sub/deep.ts"]?.[0]?.shellMentions).toBe(1)
  })

  test("buildDigest and renderFileHistory match legacy src/ output", async () => {
    const claudePath = path.join(FIXTURES_DIR, "claude-session.jsonl")
    const ref: SessionRef = {
      agent: "claude-code",
      sessionId: "claude-session",
      transcriptPath: claudePath,
      cwd: "/repo",
      recordedAt: 1766228400000,
    }
    const msgs = await normalizeClaudeTranscript(claudePath)
    const transcripts = [{ ref, messages: msgs }]
    const hits = { "claude-code:claude-session": 2 }
    expect(buildDigest(transcripts, hits)).toBe(legacyTranscripts.buildDigest(transcripts, hits))
    expect(buildDigest(transcripts, { "claude-code:claude-session": 0 })).toBe(
      legacyTranscripts.buildDigest(transcripts, { "claude-code:claude-session": 0 }),
    )

    const links = [
      {
        agent: "claude-code" as const,
        sessionId: "claude-session",
        edits: 1,
        shellMentions: 0,
        firstAt: 1766228405000,
        lastAt: 1766228405000,
        touches: [
          {
            path: "/repo/src/auth.ts",
            op: "edit" as const,
            tool: "Edit",
            timestamp: 1766228405000,
            prompt: "Update timeout",
            rationale: "Bumping timeout to 5000ms",
            change: "- const TIMEOUT = 1000\n+ const TIMEOUT = 5000",
          },
        ],
      },
    ]
    expect(renderFileHistory("src/auth.ts", [])).toBe(legacyTouches.renderFileHistory("src/auth.ts", []))
    expect(renderFileHistory("src/auth.ts", links)).toBe(legacyTouches.renderFileHistory("src/auth.ts", links))

    const chunkDiffText = "@@ -1 +1 @@\n-const TIMEOUT = 1000\n+const TIMEOUT = 5000"
    const modernScoped = renderFileHistory("src/auth.ts", links, {
      label: "chunk 1/2",
      lines: changedLines(chunkDiffText),
    })
    const legacyScoped = legacyTouches.renderFileHistory("src/auth.ts", links, {
      label: "chunk 1/2",
      lines: { added: new Set(["const TIMEOUT = 5000"]), removed: new Set(["const TIMEOUT = 1000"]) },
    })
    expect(modernScoped).toBe(legacyScoped)
    expect(modernScoped).toContain("whose snippets match chunk 1/2")

    // Large multi-block history exceeding the 40 KB budget: O(T) newest-first trimming must match legacy byte-for-byte.
    const makeTouches = (prefix: string, n: number): FileTouch[] =>
      Array.from({ length: n }, (_, i) => ({
        path: "/repo/src/auth.ts",
        op: "edit" as const,
        tool: "Edit",
        timestamp: 1766228400000 + i * 1000,
        prompt: i % 3 === 1 ? undefined : `${prefix}-prompt-${Math.floor(i / 4)} ${"p".repeat(120)}`,
        rationale: i % 2 === 0 ? `${prefix}-rationale-${Math.floor(i / 3)} ${"r".repeat(120)}` : undefined,
        change: `- old_${prefix}_${i}\n+ new_${prefix}_${i} ${"x".repeat(400)}`,
      }))
    const bigLinks = [
      { agent: "claude-code" as const, sessionId: "s1", edits: 60, shellMentions: 0, touches: makeTouches("a", 60) },
      { agent: "opencode" as const, sessionId: "s2", edits: 60, shellMentions: 0, touches: makeTouches("b", 60) },
    ]
    const trimmed = renderFileHistory("src/auth.ts", bigLinks)
    expect(trimmed.length).toBeLessThanOrEqual(40_000)
    expect(trimmed).toBe(legacyTouches.renderFileHistory("src/auth.ts", bigLinks))
  })

  test("createSessions.transcripts and fileMap integrate all three agents", async () => {
    const ocRaw = readFileSync(path.join(FIXTURES_DIR, "opencode-export.json"), "utf8")
    const claudePath = path.join(FIXTURES_DIR, "claude-session.jsonl")
    const store = { ...makeTouchStore(), listSessions: () => [] }
    const tools: ToolRunner = {
      async resolve() {
        return "/usr/bin/mock"
      },
      reset() {},
      async run(tool, args) {
        if (tool === "git" && args[0] === "rev-parse") return { stdout: "/repo\n", stderr: "" }
        if (tool === "opencode" && args[0] === "session" && args[1] === "export") {
          return { stdout: ocRaw, stderr: "" }
        }
        throw new Error(`unexpected: ${tool} ${args.join(" ")}`)
      },
    }
    const sessions = createSessions({ store, tools })
    const pr: PRRecord = {
      id: "acme-widget-42",
      url: "https://github.com/acme/widget/pull/42",
      owner: "acme",
      repo: "widget",
      number: 42,
      agent: "claude-code",
      directory: "/repo",
      sessions: [
        { agent: "claude-code", sessionId: "claude-session", transcriptPath: claudePath, cwd: "/repo", recordedAt: 1 },
        { agent: "opencode", sessionId: "ses_fixture_001", cwd: "/repo", recordedAt: 2 },
      ],
      createdAt: 1,
      updatedAt: 1,
    }
    const files: PRFile[] = [
      { path: "src/auth.ts", status: "modified", additions: 1, deletions: 1 },
      { path: "src/rate.ts", status: "added", additions: 5, deletions: 0 },
    ]
    const loaded = await sessions.transcripts(pr)
    expect(loaded.map((t) => t.ref.agent)).toEqual(["claude-code", "opencode"])

    const map = await sessions.fileMap(pr, files)
    expect(map.byFile["src/auth.ts"]?.[0]?.agent).toBe("claude-code")
    expect(map.byFile["src/rate.ts"]?.[0]?.agent).toBe("opencode")
    expect(map.sessionHits["opencode:ses_fixture_001"]).toBe(1)
  })
})
