/** Review findings 15, 22 and 23: captured PRs attach to the right record, and upgrades add nothing. */
import { describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { hookPath, install, status, upgrade } from "../../src/capture/installers.ts"
import { cleanup, harness, sandbox } from "../capture/helpers.ts"

cleanup()

describe("15, 23: which PR a capture belongs to", () => {
  const send = async (h: ReturnType<typeof harness>, url: string, sessionId: string) => {
    mkdirSync(h.inbox, { recursive: true })
    writeFileSync(path.join(h.inbox, `p.x.${sessionId}.json`), JSON.stringify({ url, agent: "claude-code", sessionId }))
    await h.inboxService.drain()
  }

  test("owner and repo are compared, not just the id", async () => {
    const h = harness()
    await send(h, "https://github.com/a-b/c/pull/1", "mine")
    await send(h, "https://github.com/a/b-c/pull/1", "theirs")
    expect(h.store.listPRs().map((p) => [p.owner, p.repo, p.sessions.map((s) => s.sessionId)])).toEqual([["a-b", "c", ["mine"]]])
    expect(existsSync(path.join(h.inbox, "failed", "p.x.theirs.json"))).toBe(true)
  })

  test("case does not make a second PR", async () => {
    const h = harness()
    await send(h, "https://github.com/acme/app/pull/7", "one")
    await send(h, "https://github.com/Acme/App/pull/7", "two")
    const prs = h.store.listPRs()
    expect(prs).toHaveLength(1)
    expect(prs[0]!.sessions.map((s) => s.sessionId)).toEqual(["one", "two"])
    expect(h.named("capture.received").map((e: any) => e.prId)).toEqual(["acme-app-7", "acme-app-7"])
  })
})

describe("22: upgrade refreshes only what is still there", () => {
  const paths = (box: { userHome: string }) => ({
    claude: path.join(box.userHome, ".claude", "settings.json"),
    agyConfig: path.join(box.userHome, ".gemini", "config", "config.json"),
    plugin: path.join(box.userHome, ".gemini", "config", "plugins", "meatfirewall"),
  })
  const json = (file: string) => JSON.parse(readFileSync(file, "utf8"))

  test("a disabled Antigravity plugin stays disabled while its script is refreshed", () => {
    const box = sandbox()
    mkdirSync(path.dirname(paths(box).agyConfig), { recursive: true })
    writeFileSync(paths(box).agyConfig, '{"plugins":{"meatfirewall":{"enabled":true}}}')
    install("antigravity", box)
    const off = '{"plugins":{"meatfirewall":{"enabled":false}}}'
    writeFileSync(paths(box).agyConfig, off)
    appendFileSync(hookPath(box.home), "# older\n")
    expect(upgrade("antigravity", box).installed).toBe("yes")
    expect(readFileSync(paths(box).agyConfig, "utf8")).toBe(off)
    expect(readFileSync(hookPath(box.home), "utf8")).not.toContain("# older")
  })

  test("a deleted hook or manifest is not restored", () => {
    const box = sandbox()
    const file = paths(box).claude
    install("claude-code", box)
    const settings = json(file)
    delete settings.hooks.SessionStart
    // An older command for the entry that is left.
    settings.hooks.PostToolUse[0].hooks[0].command = `/bin/sh '${hookPath(box.home)}' claude-code`
    writeFileSync(file, JSON.stringify(settings, null, 2))
    expect(upgrade("claude-code", box).installed).toBe("outdated")
    expect(json(file).hooks.SessionStart).toBeUndefined()
    expect(json(file).hooks.PostToolUse[0].hooks[0].command).toStartWith("[ ! -f ")
    expect(install("claude-code", box).installed).toBe("yes")

    install("antigravity", box)
    rmSync(path.join(paths(box).plugin, "plugin.json"))
    upgrade("antigravity", box)
    expect(existsSync(path.join(paths(box).plugin, "plugin.json"))).toBe(false)
    expect(status("antigravity", box).installed).toBe("outdated")
  })
})
