import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { agentStatus } from "@meatfirewall/shared"
import { install } from "../../src/capture/installers.ts"
import { createCaptureService, startCapture } from "../../src/capture/service.ts"
import { cleanup, harness, listInbox, prEvent, runHook } from "./helpers.ts"

cleanup()

describe("capture service", () => {
  test("test capture goes through the real script and inbox and stores nothing", async () => {
    const h = harness()
    const service = createCaptureService(h.deps)
    expect(await service.testCapture()).toEqual({ received: true })
    expect([h.store.listPRs().length, h.store.listSessions({ since: 0 }).length, h.events.length]).toEqual([0, 0, 0])
    expect(listInbox(h).filter((n) => n.endsWith(".json"))).toEqual([])
  })

  test("on Windows it says that agents cannot report yet, and installs nothing", async () => {
    const h = harness()
    const service = createCaptureService({ ...h.deps, platform: "win32" })
    for (const agent of await service.status()) expect(agent).toMatchObject({ installed: "no", error: expect.stringContaining("Windows") })
    await expect(service.install("claude-code")).rejects.toThrow("Windows")
    await expect(service.testCapture()).rejects.toThrow("Windows")
    expect((await createCaptureService(h.deps).status())[0]!.installed).toBe("no")
  })

  test("test capture also works while the inbox is being watched", async () => {
    const h = harness()
    const running = await startCapture(h.deps)
    expect(await running.service.testCapture()).toEqual({ received: true })
    await running.stop()
  })

  test("reports each agent in the contract's shape, with the last event and set-aside files", async () => {
    const h = harness()
    const service = createCaptureService(h.deps)
    runHook(h, prEvent(h.root))
    mkdirSync(h.inbox, { recursive: true })
    writeFileSync(path.join(h.inbox, "p.opencode.1.json"), "nope")
    await h.inboxService.drain()
    await service.install("claude-code")
    const agents = await service.status()
    for (const a of agents) agentStatus.strict().parse(a)
    expect(agents.map((a) => a.agent)).toEqual(["claude-code", "opencode", "antigravity"])
    expect(agents[0]).toMatchObject({ installed: "yes", error: null })
    expect(agents[0]!.lastEventAt).toBeGreaterThan(0)
    expect(agents[1]!.error).toContain("1 capture event(s)")
    expect((await service.uninstall("claude-code")).installed).toBe("no")
  })

  test("startup upgrades our installs and never touches the old plugin's", async () => {
    const h = harness()
    const shim = path.join(h.userHome, ".config", "opencode", "plugins", "meatfirewall.js")
    mkdirSync(path.dirname(shim), { recursive: true })
    writeFileSync(shim, "// meatfirewall-opencode-shim v0\n")
    const settings = path.join(h.userHome, ".claude", "settings.json")
    mkdirSync(path.dirname(settings), { recursive: true })
    const legacy = JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node", args: ["/x/MeatFirewall/scripts/claude-hook.mjs"] }] }] },
    })
    writeFileSync(settings, legacy)
    const running = await startCapture(h.deps)
    await running.stop()
    expect(readFileSync(shim, "utf8")).toContain("meatfirewall-capture")
    expect(readFileSync(settings, "utf8")).toBe(legacy)
  })
})

describe("the OpenCode plugin", () => {
  async function load(h: ReturnType<typeof harness>) {
    install("opencode", h)
    const file = path.join(h.userHome, ".config", "opencode", "plugins", "meatfirewall.js")
    const plugin = (await import(pathToFileURL(file).href)).default
    let hook: (event: unknown) => Promise<void> = async () => {}
    let disposed = false
    const stop = await plugin.setup({
      location: { directory: h.root },
      session: {
        list: async () => ({
          data: [{ id: "ses_recent", time: { updated: Date.now() } }, { id: "ses_old", time: { updated: 1 } }, { id: "ses_1" }],
        }),
      },
      tool: {
        hook: async (name: string, cb: typeof hook) => {
          expect(name).toBe("execute.after")
          hook = cb
          return { dispose: async () => void (disposed = true) }
        },
      },
    })
    return { plugin, run: (event: unknown) => hook(event), dispose: async () => (await stop(), disposed) }
  }
  const call = (command: string, extra: Record<string, unknown> = {}) => ({
    tool: "bash",
    status: "completed",
    sessionID: "ses_1",
    input: { command },
    result: { content: [{ type: "text", text: "Creating pull request\nhttps://github.com/o/r/pull/4\n" }] },
    ...extra,
  })

  test("writes the event the inbox understands", async () => {
    const h = harness()
    const p = await load(h)
    expect(p.plugin.id).toBe("meatfirewall-capture")
    await p.run(call("gh pr create --fill"))
    expect(listInbox(h)).toEqual([expect.stringMatching(/^p\.opencode\..*\.json$/)])
    await h.inboxService.drain()
    const pr = h.store.getPR("o-r-4")!
    expect(pr).toMatchObject({ agent: "opencode", directory: h.root })
    expect(pr.sessions.map((s) => s.sessionId)).toEqual(["ses_1"])
    expect(
      h.store
        .listSessions({ since: 0 })
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual(["ses_1", "ses_recent"])
    expect(await p.dispose()).toBe(true)
  })

  test("ignores other tools and commands, and never throws", async () => {
    const h = harness()
    const p = await load(h)
    await p.run(call("ls"))
    await p.run(call("gh pr create", { tool: "read" }))
    await p.run(call("gh pr create", { status: "error" }))
    await p.run(undefined)
    expect(listInbox(h)).toEqual([])
    writeFileSync(path.join(h.home, "inbox"), "not a folder")
    await p.run(call("gh pr create"))
  })

  test("imports nothing outside Node's own modules", () => {
    const source = readFileSync(path.join(import.meta.dir, "../../src/capture/opencode-shim.js.txt"), "utf8")
    for (const [, from] of source.matchAll(/^import .* from "([^"]+)"/gm)) expect(from).toStartWith("node:")
  })
})
