import { describe, expect, test } from "bun:test"
import { AppError, type FileTouch, type PRFile, type PRRecord } from "@meatfirewall/shared"
import type { ToolRunner } from "../ports.ts"
import {
  createSessions,
  exportOpencodeSession,
  listOpencodeSessions,
  normalizeOpencodeMessages,
  opencodeTouches,
  parseOpencodeExport,
  parseOpencodeList,
} from "./index.ts"

describe("OpenCode export reader (ToolRunner)", () => {
  test("passes --standalone to opencode session export and parses v2.6.6 format", async () => {
    const calls: { tool: string; args: string[]; cwd?: string }[] = []
    const tools: ToolRunner = {
      async resolve() {
        return "/opt/opencode/bin/opencode"
      },
      reset() {},
      async run(tool, args, opts) {
        calls.push({ tool, args, cwd: opts?.cwd })
        return {
          stdout: JSON.stringify({
            info: { id: "ses_1", title: "Demo", time: { created: 1000, updated: 2000 } },
            messages: [
              { id: "1", type: "user", text: "Fix bug", time: { created: 1000 } },
              {
                id: "2",
                type: "assistant",
                time: { created: 1005 },
                content: [
                  { type: "text", text: "Editing app.ts" },
                  {
                    type: "tool",
                    name: "edit",
                    state: { status: "completed", input: { filePath: "/repo/app.ts", oldString: "a", newString: "b" } },
                  },
                ],
              },
            ],
          }),
          stderr: "",
        }
      },
    }

    const exported = await exportOpencodeSession(tools, "ses_1")
    expect(exported?.info?.time?.updated).toBe(2000)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.tool).toBe("opencode")
    expect(calls[0]?.args).toEqual(["session", "export", "--standalone", "ses_1"])
    expect(normalizeOpencodeMessages(exported!.messages)).toHaveLength(2)
    expect(opencodeTouches(exported!.messages)).toHaveLength(1)
  })

  test("skips malformed and unrecognized entries gracefully (§10)", () => {
    const raw = JSON.stringify({
      info: { id: "ses_weird", time: { updated: 5000 } },
      messages: [
        null,
        42,
        "garbage",
        { type: "future_unknown_type", foo: "bar" },
        { type: "compaction", summary: "..." },
        { type: "user", text: 12345 }, // wrong type for text
        { type: "user", text: "Real prompt", time: { created: 100 } },
        {
          type: "assistant",
          content: [
            null,
            "not-a-part",
            { type: "unknown_part", payload: {} },
            { type: "text", text: "Valid rationale" },
            { type: "tool", name: "write", state: null },
            { type: "tool", name: "write", state: { status: "completed", input: { filePath: "/repo/ok.ts", content: "ok" } } },
            { type: "tool", name: "edit", state: { status: "error", input: { filePath: "/repo/bad.ts", oldString: "x", newString: "y" } } },
          ],
        },
      ],
    })

    const exported = parseOpencodeExport(raw)
    expect(exported).toBeDefined()
    const msgs = normalizeOpencodeMessages(exported!.messages)
    expect(msgs).toHaveLength(2)
    expect(msgs[0]?.text).toBe("Real prompt")
    expect(msgs[1]?.text).toBe("Valid rationale")

    const touches = opencodeTouches(exported!.messages)
    expect(touches).toHaveLength(1)
    expect(touches[0]?.path).toBe("/repo/ok.ts")
  })

  test("handles bare array, invalid JSON, and non-object top-level safely", () => {
    expect(parseOpencodeExport("")).toBeUndefined()
    expect(parseOpencodeExport("{not json")).toBeUndefined()
    expect(parseOpencodeExport('{"info":{}}')).toBeUndefined()
    expect(parseOpencodeExport('[{"type":"user","text":"hi"}]')?.messages).toHaveLength(1)

    expect(parseOpencodeList("not json")).toEqual([])
    expect(parseOpencodeList('[{"id":"s1","updated":100},{"bad":true},null]')).toEqual([
      { id: "s1", title: undefined, updated: 100, created: undefined, projectId: undefined, directory: undefined },
    ])
  })

  test("when opencode is missing, returns undefined/empty and falls back to cached touches in fileMap", async () => {
    const warnings: string[] = []
    const tools: ToolRunner = {
      async resolve() {
        return undefined
      },
      reset() {},
      async run(tool) {
        if (tool === "opencode") throw new AppError("tool_missing", "opencode not found")
        if (tool === "git") return { stdout: "/repo\n", stderr: "" }
        throw new Error("unexpected")
      },
    }
    const logger = {
      info() {},
      warn(msg: string) {
        warnings.push(msg)
      },
      error() {},
    }

    expect(await exportOpencodeSession(tools, "ses_missing", logger)).toBeUndefined()
    expect(await listOpencodeSessions(tools, "/repo", 50, logger)).toEqual([])
    expect(warnings.length).toBe(2)

    const cachedTouches: FileTouch[] = [{ path: "/repo/src/cached.ts", op: "edit", tool: "edit", timestamp: 500 }]
    const store = {
      listSessions: () => [],
      getTouches: () => ({ sig: "v8|1000", touches: cachedTouches }),
      putTouches: () => {},
    }
    const sessions = createSessions({ store, tools, logger })
    const pr: PRRecord = {
      id: "acme-widget-1",
      url: "https://github.com/acme/widget/pull/1",
      owner: "acme",
      repo: "widget",
      number: 1,
      agent: "opencode",
      directory: "/repo",
      sessions: [{ agent: "opencode", sessionId: "ses_cached", cwd: "/repo", recordedAt: 500 }],
      createdAt: 1,
      updatedAt: 1,
    }
    const files: PRFile[] = [{ path: "src/cached.ts", status: "modified", additions: 1, deletions: 1 }]
    const map = await sessions.fileMap(pr, files)
    expect(map.byFile["src/cached.ts"]?.[0]?.sessionId).toBe("ses_cached")
  })

  test("skips opencode session export when list signature matches cached touches", async () => {
    const cachedTouches: FileTouch[] = [{ path: "/repo/src/cached.ts", op: "edit", tool: "edit", timestamp: 500 }]
    const calls: string[][] = []
    const tools: ToolRunner = {
      async resolve() {
        return "/opt/opencode/bin/opencode"
      },
      reset() {},
      async run(tool, args) {
        if (tool === "git") return { stdout: "/repo\n", stderr: "" }
        calls.push(args)
        if (args[1] === "list") {
          return { stdout: JSON.stringify([{ id: "ses_fresh", updated: 2000, directory: "/repo" }]), stderr: "" }
        }
        throw new Error("export should not be called on fresh cache hit")
      },
    }
    const store = {
      listSessions: () => [],
      getTouches: () => ({ sig: "v9|2000", touches: cachedTouches }),
      putTouches: () => {},
    }
    const sessions = createSessions({ store, tools })
    const pr: PRRecord = {
      id: "acme-widget-2",
      url: "https://github.com/acme/widget/pull/2",
      owner: "acme",
      repo: "widget",
      number: 2,
      agent: "opencode",
      directory: "/repo",
      sessions: [{ agent: "opencode", sessionId: "ses_fresh", cwd: "/repo", recordedAt: 500 }],
      createdAt: 1,
      updatedAt: 1,
    }
    const files: PRFile[] = [{ path: "src/cached.ts", status: "modified", additions: 1, deletions: 1 }]
    const map = await sessions.fileMap(pr, files)
    expect(map.byFile["src/cached.ts"]?.[0]?.sessionId).toBe("ses_fresh")
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]).toBe("list")
  })
})
