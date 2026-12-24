import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { MAX_EVENT_BYTES, MAX_INBOX_FILES, RETRY_DELAYS_MS, createInbox } from "../../src/capture/inbox.ts"
import { loadClaudeTranscripts } from "../../src/sessions/transcripts.ts"
import { claudeTouches } from "../../src/sessions/touches.ts"
import { cleanup, fakeTools, harness, listInbox, prEvent, runHook, sandbox, sessionEvent } from "./helpers.ts"

cleanup()

const drop = (h: { inbox: string }, name: string, content: unknown) => {
  mkdirSync(h.inbox, { recursive: true })
  writeFileSync(path.join(h.inbox, name), typeof content === "string" ? content : JSON.stringify(content))
}
const failed = (h: { inbox: string }) => {
  try {
    return readdirSync(path.join(h.inbox, "failed")).sort()
  } catch {
    return []
  }
}

describe("from the hook script to the store", () => {
  test("records the PR with the session that opened it, and leaves others from the same folder to discovery", async () => {
    const h = harness()
    runHook(h, sessionEvent(h.root, "planner"))
    runHook(h, sessionEvent("/somewhere/else", "unrelated"))
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()

    const pr = h.store.getPR("o-r-7")!
    expect(pr).toMatchObject({
      url: "https://github.com/o/r/pull/7",
      owner: "o",
      repo: "r",
      number: 7,
      agent: "claude-code",
      directory: h.root,
    })
    expect(pr.sessions.map((s) => s.sessionId)).toEqual(["sess-1"])
    expect(
      h.store
        .listSessions({ since: 0 })
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual(["planner", "sess-1", "unrelated"])
    expect(h.named("capture.received")).toEqual([{ prId: "o-r-7", title: null, agent: "claude-code" }])
    expect(h.named("prs.changed")).toHaveLength(1)
    expect(listInbox(h)).toEqual([])
  })

  test("the same event again changes nothing and announces nothing", async () => {
    const h = harness()
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()
    const before = h.store.getPR("o-r-7")!
    h.events.length = 0
    h.advance(1000)
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()
    expect(h.store.getPR("o-r-7")).toEqual(before)
    expect(h.events).toEqual([])
    expect(h.store.listPRs()).toHaveLength(1)
  })

  test("a second session on a known PR is added to it", async () => {
    const h = harness()
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()
    runHook(h, prEvent(h.root, undefined, { session_id: "sess-2" }))
    await h.inboxService.drain()
    expect(h.store.getPR("o-r-7")!.sessions.map((s) => s.sessionId)).toEqual(["sess-1", "sess-2"])
    expect(h.named("capture.received")).toHaveLength(2)
  })

  test("a new session on a PR that was looked at has discovery look again; the same one does not", async () => {
    const h = harness()
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()
    h.store.updatePR("o-r-7", (pr) => ({ ...pr, discoveredAt: 1 }))
    runHook(h, prEvent(h.root))
    await h.inboxService.drain()
    expect(h.store.getPR("o-r-7")!.discoveredAt).toBe(1)
    runHook(h, prEvent(h.root, undefined, { session_id: "sess-2" }))
    await h.inboxService.drain()
    expect(h.store.getPR("o-r-7")!.discoveredAt).toBeUndefined()
  })

  test("asks gh about the right branch when the output has no URL", async () => {
    const { tools, calls } = fakeTools((args) =>
      args[0] === "remote" ? "origin\thttps://github.com/o/r.git (fetch)\n" : "https://github.com/o/r/pull/9\n",
    )
    const h = harness(sandbox(), { tools })
    runHook(h, prEvent(h.root, "", { tool_input: { command: "gh pr create --web --head=feature/x" } }))
    await h.inboxService.drain()
    expect(calls[0]).toEqual({ args: ["pr", "view", "feature/x", "--json", "url", "--jq", ".url"], cwd: h.root })
    expect(h.store.getPR("o-r-9")?.branch).toBe("feature/x")
  })

  test("one opened with glab arrives by its printed address, or by its branch", async () => {
    const { tools, calls } = fakeTools((args) =>
      args[0] === "remote" ? "origin\tgit@gitlab.com:o/s/r.git (fetch)\n" : "https://gitlab.com/o/s/r/-/merge_requests/9\n",
    )
    const h = harness(sandbox(), { tools })
    const glab = (flags: string) => ({ tool_input: { command: `git push && glab mr create ${flags}` } })
    runHook(h, prEvent(h.root, "!8 Title (x)\n https://gitlab.com/o/s/r/-/merge_requests/8", glab("--fill --yes")))
    await h.inboxService.drain()
    expect(h.store.getPR("gitlab.com-o-s-r-8")).toMatchObject({ owner: "o/s", repo: "r", number: 8, directory: h.root })
    // With glab, -H names another project and -s the branch.
    calls.length = 0
    runHook(h, prEvent(h.root, "", glab("--web -H evil/x -s feature/x")))
    await h.inboxService.drain()
    expect(calls[0]).toEqual({ args: ["mr", "view", "feature/x", "--output", "json", "--jq", ".web_url"], cwd: h.root })
    expect(h.store.getPR("gitlab.com-o-s-r-9")?.branch).toBe("feature/x")
  })

  test("never passes a flag from the command to gh as a branch", async () => {
    const { tools, calls } = fakeTools()
    const h = harness(sandbox(), { tools })
    runHook(h, prEvent(h.root, "", { tool_input: { command: "gh pr create --head --repo=evil/x" } }))
    await h.inboxService.drain()
    expect(calls[0]!.args).toEqual(["pr", "view", "--json", "url", "--jq", ".url"])
  })

  test("retries an unresolved PR with growing waits, then sets it aside", async () => {
    const { tools, calls } = fakeTools()
    const h = harness(sandbox(), { tools })
    runHook(h, prEvent(h.root, ""))
    await h.inboxService.drain()
    await h.inboxService.drain()
    expect(calls).toHaveLength(1)
    expect(listInbox(h)).toHaveLength(1)
    // The session is kept meanwhile.
    expect(h.store.listSessions({ since: 0 })).toHaveLength(1)
    for (const delay of RETRY_DELAYS_MS) {
      h.advance(delay + 1)
      await h.inboxService.drain()
    }
    expect(calls).toHaveLength(RETRY_DELAYS_MS.length + 1)
    expect(listInbox(h)).toEqual([])
    expect(failed(h)).toHaveLength(1)
    expect(h.store.listPRs()).toEqual([])
  })

  test("gives up at once on an event too old to matter", async () => {
    const h = harness(sandbox(), { tools: fakeTools().tools })
    runHook(h, prEvent(h.root, ""))
    h.advance(15 * 24 * 3600 * 1000)
    await h.inboxService.drain()
    expect([listInbox(h).length, failed(h).length]).toEqual([0, 1])
  })

  test("a help or dry run records no PR", async () => {
    const { tools, calls } = fakeTools(() => "https://github.com/o/r/pull/9")
    const h = harness(sandbox(), { tools })
    runHook(h, prEvent(h.root, "", { tool_input: { command: "gh pr create --help" } }))
    await h.inboxService.drain()
    expect([calls.length, h.store.listPRs().length, listInbox(h).length, failed(h).length]).toEqual([0, 0, 0, 0])
  })

  test("a mention of the command is dropped", async () => {
    const h = harness()
    runHook(h, prEvent(h.root, undefined, { tool_input: { command: "echo 'gh pr create'" } }))
    await h.inboxService.drain()
    expect([h.store.listPRs().length, listInbox(h).length, failed(h).length]).toEqual([0, 0, 0])
  })
})

describe("Antigravity", () => {
  const event = (h: { root: string }, transcript: string, extra: Record<string, unknown> = {}) => ({
    hookEventName: "PostToolUse",
    conversationId: "conv-1",
    workspacePaths: [h.root],
    transcriptPath: transcript,
    stepIdx: 4,
    toolCall: { name: "run_command", args: { CommandLine: '"gh pr create --fill"' } },
    ...extra,
  })

  test("takes the URL from the transcript at the tool call, not from earlier or much later", async () => {
    const h = harness()
    const transcript = path.join(h.userHome, ".gemini", "antigravity", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl")
    mkdirSync(path.dirname(transcript), { recursive: true })
    const line = (step_index: number, n: number) => JSON.stringify({ step_index, content: `https://github.com/o/r/pull/${n}\n` })
    writeFileSync(transcript, [line(1, 1), line(5, 2), line(60, 3)].join("\n"))
    // No path in the payload: found through the brain layout under the given home.
    runHook(h, JSON.stringify(event(h, "")), { agent: "antigravity" })
    await h.inboxService.drain()
    expect(h.store.listPRs().map((p) => p.number)).toEqual([2])
    expect(h.store.getPR("o-r-2")!.sessions[0]).toMatchObject({
      agent: "antigravity",
      sessionId: "conv-1",
      transcriptPath: realpathSync(transcript),
      cwd: h.root,
    })
  })

  test("falls back to gh, and ignores failed commands", async () => {
    const { tools } = fakeTools(() => "https://github.com/o/r/pull/3")
    const h = harness(sandbox(), { tools })
    drop(h, "a.json", event(h, "/nowhere.jsonl", { error: "exit 1" }))
    await h.inboxService.drain()
    expect(h.store.listPRs()).toEqual([])
    drop(h, "b.json", event(h, "/nowhere.jsonl"))
    await h.inboxService.drain()
    expect(h.store.getPR("o-r-3")?.agent).toBe("antigravity")
  })
})

describe("what today's scripts write", () => {
  test("bare Claude payloads, generic intake bodies, PR records and session records", async () => {
    const h = harness()
    drop(h, "raw.json", prEvent(h.root, "https://github.com/o/r/pull/1"))
    drop(h, "generic.json", { url: "https://github.com/o/r/pull/2", agent: "opencode", directory: h.root, sessionId: "ses_1" })
    drop(h, "record.json", {
      id: "o-r-3",
      url: "https://github.com/o/r/pull/3",
      owner: "o",
      repo: "r",
      number: 3,
      agent: "antigravity",
      createdAt: 10,
      updatedAt: 10,
      sessions: [{ agent: "antigravity", sessionId: "c", recordedAt: Date.now() }],
    })
    drop(h, "session.json", { agent: "claude-code", sessionId: "old", cwd: "/x", recordedAt: Date.now() })
    await h.inboxService.drain()
    expect(failed(h)).toEqual([])
    expect(
      h.store
        .listPRs()
        .map((p) => p.number)
        .sort(),
    ).toEqual([1, 2, 3])
    expect(h.store.listSessions({ since: 0, cwd: "/x" })).toHaveLength(1)
  })
})

describe("untrusted files", () => {
  test("bad ones are set aside and good ones still go through", async () => {
    const h = harness()
    const secret = path.join(h.root, "secret.json")
    writeFileSync(secret, JSON.stringify({ url: "https://github.com/o/r/pull/66" }))
    drop(h, "not-json.json", "{nope")
    drop(h, "array.json", [1])
    drop(h, "other-host.json", { url: "https://github.com.evil.example/o/r/pull/1" })
    drop(h, "credentials.json", { url: "https://user@github.com/o/r/pull/1" })
    drop(h, "query.json", { url: "https://github.com/o/r/pull/1?x=1" })
    drop(h, "dots.json", { url: "https://github.com/o/../pull/1" })
    drop(h, "traversal.json", sessionEvent("/x", "../../etc"))
    drop(h, "huge.json", " ".repeat(MAX_EVENT_BYTES + 1))
    symlinkSync(secret, path.join(h.inbox, "link.json"))
    mkdirSync(path.join(h.inbox, "folder.json"))
    spawnSync("/usr/bin/mkfifo", [path.join(h.inbox, "pipe.json")])
    drop(h, "good.json", { url: "https://github.com/o/r/pull/1" })
    await h.inboxService.drain()

    expect(h.store.listPRs().map((p) => p.number)).toEqual([1])
    expect(failed(h)).toHaveLength(11)
    expect(listInbox(h)).toEqual([])
    expect(lstatSync(path.join(h.inbox, "failed", "link.json")).isSymbolicLink()).toBe(true)
    expect(existsSync(secret)).toBe(true)
  })

  test("logs carry no event content", async () => {
    const h = harness()
    drop(h, "a.json", "{ SECRET-TOKEN")
    drop(h, "b.json", { url: "SECRET-URL" })
    drop(h, "c.json", { hook_event_name: "PostToolUse", session_id: "SECRET/ID" })
    await h.inboxService.drain()
    expect(h.logs.join("\n")).not.toContain("SECRET")
  })

  test("the rejected folder and the inbox are bounded", async () => {
    const h = harness()
    for (let i = 0; i < 130; i++) drop(h, `bad-${i}.json`, "x")
    await h.inboxService.drain()
    await h.inboxService.drain()
    expect(failed(h).length).toBe(100)

    for (let i = 0; i < MAX_INBOX_FILES + 5; i++) drop(h, `s.claude-code.${i}.json`, sessionEvent("/x", `s${i}`))
    await h.inboxService.drain()
    // Five dropped, then one pass of 500.
    expect(listInbox(h).length).toBe(MAX_INBOX_FILES - 500)
    expect(h.logs.some((l) => l.includes("over its limit"))).toBe(true)
  }, 30_000)
})

describe("failures and concurrency", () => {
  test("keeps the file while the store fails", async () => {
    const h = harness()
    let broken = true
    const store = {
      ...h.store,
      putPR: (pr: Parameters<typeof h.store.putPR>[0]) => {
        if (broken) throw new Error("disk full")
        h.store.putPR(pr)
      },
    }
    const inbox = createInbox({ ...h.deps, store })
    runHook(h, prEvent(h.root))
    await inbox.drain()
    for (let i = 0; i < 10; i++) {
      h.advance(RETRY_DELAYS_MS[0]! + 1)
      await inbox.drain()
    }
    expect([listInbox(h).length, failed(h).length, h.named("capture.received").length]).toEqual([1, 0, 0])
    broken = false
    h.advance(RETRY_DELAYS_MS[0]! + 1)
    await inbox.drain()
    expect(h.store.getPR("o-r-7")).toBeDefined()
    expect(listInbox(h)).toEqual([])
  })

  test("leaves a pass to the process that holds the lock, and takes over a dead one", async () => {
    const h = harness()
    runHook(h, prEvent(h.root))
    writeFileSync(path.join(h.inbox, ".lock"), String(process.pid))
    await h.inboxService.drain()
    expect(h.store.listPRs()).toEqual([])
    writeFileSync(path.join(h.inbox, ".lock"), "999999999")
    await h.inboxService.drain()
    expect(h.store.listPRs()).toHaveLength(1)
    expect(existsSync(path.join(h.inbox, ".lock"))).toBe(false)
  })

  test("two processes drain one inbox without losing or doubling anything", async () => {
    const h = harness()
    for (let i = 0; i < 60; i++) runHook(h, prEvent(h.root, undefined, { session_id: `s${i}` }))
    const child = path.join(h.root, "child.ts")
    const src = path.join(import.meta.dir, "../../src")
    writeFileSync(
      child,
      `import { readdirSync } from "node:fs"
import { createInbox } from ${JSON.stringify(path.join(src, "capture/inbox.ts"))}
import { openStore } from ${JSON.stringify(path.join(src, "store/index.ts"))}
const clock = { now: () => Date.now() }
const log = () => {}
const inbox = createInbox({ home: process.env.MEATFIREWALL_HOME!, userHome: process.env.HOME!, store: openStore({ home: process.env.MEATFIREWALL_HOME!, clock }), clock, events: { emit: log }, logger: { info: log, warn: log, error: log } })
while (readdirSync(inbox.dir).some((n) => n.startsWith("p."))) await inbox.drain()
`,
    )
    const env = { PATH: "/usr/bin:/bin", HOME: h.userHome, MEATFIREWALL_HOME: h.home, NODE_ENV: "test" }
    const spawn = () => Bun.spawn([process.execPath, child], { env, stderr: "pipe" })
    const children = [spawn(), spawn()]
    for (const c of children) expect([await c.exited, await new Response(c.stderr).text()]).toEqual([0, ""])
    expect(h.store.listPRs()).toHaveLength(1)
    expect(h.store.getPR("o-r-7")!.sessions).toHaveLength(60)
    expect(failed(h)).toEqual([])
  }, 30_000)

  test("start drains what is waiting, then watches, then stops", async () => {
    const h = harness(sandbox(), { scanIntervalMs: 60_000 })
    runHook(h, prEvent(h.root))
    await h.inboxService.start()
    expect(h.store.listPRs()).toHaveLength(1)
    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/8"))
    for (let i = 0; i < 100 && !h.store.getPR("o-r-8"); i++) await Bun.sleep(50)
    expect(h.store.getPR("o-r-8")).toBeDefined()
    await h.inboxService.stop()
    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/10"))
    await Bun.sleep(300)
    expect(h.store.getPR("o-r-10")).toBeUndefined()
  }, 15_000)

  test("the interval scan alone picks events up", async () => {
    const h = harness(sandbox(), { scanIntervalMs: 50 })
    await h.inboxService.start()
    runHook(h, prEvent(h.root))
    for (let i = 0; i < 100 && !h.store.getPR("o-r-7"); i++) await Bun.sleep(50)
    expect(h.store.getPR("o-r-7")).toBeDefined()
    await h.inboxService.stop()
  }, 15_000)

  test("what is stored never includes the command's output", async () => {
    const h = harness()
    runHook(h, prEvent(h.root, undefined, { tool_response: { stdout: "PRIVATE\nhttps://github.com/o/r/pull/7\n" } }))
    await h.inboxService.drain()
    expect(JSON.stringify([h.store.listPRs(), h.store.listSessions({ since: 0 })])).not.toContain("PRIVATE")
    expect(readFileSync(path.join(h.home, "app.db")).includes("PRIVATE")).toBe(false)
  })
})

describe("path boundaries", () => {
  test("drops transcript_path outside the agent's transcript folder, including symlinks, on ingest and read", async () => {
    const h = harness()
    const secretFile = path.join(h.root, "outside.jsonl")
    writeFileSync(secretFile, JSON.stringify({ type: "user", message: { role: "user", content: "svc_acme_9137" } }) + "\n")

    const claudeDir = path.join(h.userHome, ".claude", "projects", "proj")
    mkdirSync(claudeDir, { recursive: true })
    const escapeLink = path.join(claudeDir, "escape.jsonl")
    symlinkSync(secretFile, escapeLink)
    const validFile = path.join(claudeDir, "valid.jsonl")
    writeFileSync(validFile, JSON.stringify({ type: "user", message: { role: "user", content: "legit ask" } }) + "\n")

    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/42", { session_id: "outside", transcript_path: secretFile }))
    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/42", { session_id: "symlink", transcript_path: escapeLink }))
    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/42", { session_id: "valid", transcript_path: validFile }))
    await h.inboxService.drain()

    const pr = h.store.getPR("o-r-42")!
    expect(pr.sessions.find((s) => s.sessionId === "outside")?.transcriptPath).toBeUndefined()
    expect(pr.sessions.find((s) => s.sessionId === "symlink")?.transcriptPath).toBeUndefined()
    expect(pr.sessions.find((s) => s.sessionId === "valid")?.transcriptPath).toBe(validFile)

    // Even if a stored record already has an outside or symlinked path, reading refuses it.
    const poisoned = {
      ...pr,
      sessions: [
        { agent: "claude-code" as const, sessionId: "outside", transcriptPath: secretFile, recordedAt: 1 },
        { agent: "claude-code" as const, sessionId: "symlink", transcriptPath: escapeLink, recordedAt: 1 },
      ],
    }
    expect(await loadClaudeTranscripts(poisoned, h.userHome)).toEqual([])
    expect(await claudeTouches(poisoned.sessions[0]!, undefined, undefined, h.userHome)).toEqual([])
    expect(await claudeTouches(poisoned.sessions[1]!, undefined, undefined, h.userHome)).toEqual([])
  })

  test("drops cwd when its git remote does not match the PR's owner/repo", async () => {
    const { tools } = fakeTools((args) => (args[0] === "remote" ? "origin\thttps://github.com/other/repo.git (fetch)\n" : ""))
    const h = harness(sandbox(), { tools })
    runHook(h, prEvent(h.root, "https://github.com/o/r/pull/42"))
    await h.inboxService.drain()
    const pr = h.store.getPR("o-r-42")!
    expect(pr.directory).toBeUndefined()
    expect(pr.sessions[0]?.cwd).toBeUndefined()
  })
})
