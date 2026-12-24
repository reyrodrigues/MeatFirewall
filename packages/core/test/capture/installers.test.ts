import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { HOOK_SOURCE } from "../../src/capture/assets.ts"
import { accountHome, alsoProtected, assertSafeHome } from "../../src/capture/guard.ts"
import { CAPTURE_AGENTS, hookPath, install, status, uninstall, upgrade, type CaptureAgent } from "../../src/capture/installers.ts"
import { parse } from "../../src/capture/jsonc.ts"
import { cleanup, fixture, listInbox, sandbox } from "./helpers.ts"

cleanup()

type Box = ReturnType<typeof sandbox>
const paths = (box: Box) => ({
  claude: path.join(box.userHome, ".claude", "settings.json"),
  opencode: path.join(box.userHome, ".config", "opencode", "opencode.jsonc"),
  shim: path.join(box.userHome, ".config", "opencode", "plugins", "meatfirewall.js"),
  agy: path.join(box.userHome, ".gemini", "config", "plugins", "meatfirewall", "hooks.json"),
  agyConfig: path.join(box.userHome, ".gemini", "config", "config.json"),
})
const put = (file: string, content: string) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}
const read = (file: string) => readFileSync(file, "utf8")
const backupsOf = (box: Box, agent: CaptureAgent) => {
  const dir = path.join(box.home, "backups", agent)
  return existsSync(dir) ? readdirSync(dir).map((n) => read(path.join(dir, n))) : []
}
const shell = (box: Box, command: string, input: string) =>
  spawnSync("/bin/sh", ["-c", command], { input, env: { PATH: "/usr/bin:/bin", HOME: box.userHome }, encoding: "utf8" })

describe("Claude Code", () => {
  test("adds two hooks, keeps everything else, and uninstall restores the file byte for byte", () => {
    const box = sandbox()
    const file = paths(box).claude
    put(file, fixture("claude-settings.json"))
    chmodSync(file, 0o640)
    expect(status("claude-code", box)).toMatchObject({ detected: true, installed: "no", error: null, configPath: file })

    expect(install("claude-code", box).installed).toBe("yes")
    const after = JSON.parse(read(file))
    expect(after.unknownKey).toEqual({ nested: [1, 2, 3] })
    expect(after.hooks.Stop).toHaveLength(1)
    expect(after.hooks.SessionStart).toHaveLength(2)
    expect(after.hooks.SessionStart[0].hooks[0].command).toBe("other-tool hook")
    expect(after.hooks.PostToolUse).toEqual([expect.objectContaining({ matcher: "Bash" })])
    expect(statSync(file).mode & 0o777).toBe(0o640)
    expect(read(hookPath(box.home))).toBe(HOOK_SOURCE)
    expect(statSync(hookPath(box.home)).mode & 0o777).toBe(0o700)
    expect(backupsOf(box, "claude-code")).toEqual([fixture("claude-settings.json")])

    const installed = read(file)
    install("claude-code", box)
    expect(read(file)).toBe(installed)
    expect(backupsOf(box, "claude-code")).toHaveLength(1)

    expect(uninstall("claude-code", box).installed).toBe("no")
    expect(read(file)).toBe(fixture("claude-settings.json"))
    uninstall("claude-code", box)
    expect(backupsOf(box, "claude-code")).toHaveLength(2)
  })

  test("the installed command runs the installed script, and is harmless once it is gone", () => {
    const box = sandbox()
    const ctx = { ...box, home: path.join(box.root, "it's here") }
    install("claude-code", ctx)
    const command: string = JSON.parse(read(paths(box).claude)).hooks.PostToolUse[0].hooks[0].command
    expect(shell(box, command, '{"x":"gh pr create"}').status).toBe(0)
    expect(listInbox({ inbox: path.join(ctx.home, "inbox") })).toHaveLength(1)
    spawnSync("/bin/mv", [hookPath(ctx.home), `${hookPath(ctx.home)}.gone`])
    const gone = shell(box, command, "{}")
    expect([gone.status, gone.stdout, gone.stderr]).toEqual([0, "", ""])
    expect(status("claude-code", ctx).installed).toBe("outdated")
  })

  test("creates a private file when there is none, and leaves an empty object behind", () => {
    const box = sandbox()
    expect(status("claude-code", box)).toMatchObject({ detected: false, installed: "no" })
    expect(uninstall("claude-code", box).installed).toBe("no")
    expect(existsSync(paths(box).claude)).toBe(false)
    expect(install("claude-code", box).installed).toBe("yes")
    expect(statSync(paths(box).claude).mode & 0o777).toBe(0o600)
    uninstall("claude-code", box)
    expect(JSON.parse(read(paths(box).claude))).toEqual({})
  })

  test("writes through a symlink, including one whose target does not exist yet", () => {
    for (const exists of [true, false]) {
      const box = sandbox()
      const target = path.join(box.root, "dotfiles", "settings.json")
      mkdirSync(path.dirname(target), { recursive: true })
      if (exists) writeFileSync(target, fixture("claude-settings.json"))
      mkdirSync(path.dirname(paths(box).claude), { recursive: true })
      symlinkSync(target, paths(box).claude)
      install("claude-code", box)
      expect(lstatSync(paths(box).claude).isSymbolicLink()).toBe(true)
      expect(read(target)).toContain("mf-hook")
    }
  })

  test("replaces the old checkout's hooks only on install, and spares a namesake", () => {
    const box = sandbox()
    const file = paths(box).claude
    put(file, fixture("claude-settings.legacy.json"))
    expect(status("claude-code", box).installed).toBe("legacy")
    expect(upgrade("claude-code", box).installed).toBe("legacy")
    expect(uninstall("claude-code", box).installed).toBe("legacy")
    expect(read(file)).toBe(fixture("claude-settings.legacy.json"))

    expect(install("claude-code", box).installed).toBe("yes")
    const text = read(file)
    expect(text).not.toContain("MeatFirewall/scripts")
    expect(text).toContain("/nowhere/other-project/claude-hook.mjs")
    expect(text).toContain("other-tool hook")
  })

  test("recognises the old script by its content when the checkout has another name", () => {
    const box = sandbox()
    const script = path.join(box.root, "renamed checkout", "claude-hook.mjs")
    put(script, "// MeatFirewall hook for Claude Code.\n")
    put(paths(box).claude, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node '${script}'` }] }] } }))
    expect(status("claude-code", box).installed).toBe("legacy")
    put(script, "// somebody else's\n")
    expect(status("claude-code", box).installed).toBe("no")
  })

  test("reports an edited install as outdated and repairs it", () => {
    const box = sandbox()
    install("claude-code", box)
    const file = paths(box).claude
    writeFileSync(file, read(file).replace('"matcher": "Bash"', '"matcher": "Read"'))
    expect(status("claude-code", box).installed).toBe("outdated")
    expect(upgrade("claude-code", box).installed).toBe("yes")
    writeFileSync(hookPath(box.home), "#!/bin/sh\n# old version\n")
    expect(status("claude-code", box).installed).toBe("outdated")
    const config = read(file)
    expect(upgrade("claude-code", box).installed).toBe("yes")
    expect(read(file)).toBe(config)
  })

  test("says when hooks are switched off", () => {
    const box = sandbox()
    put(paths(box).claude, '{ "disableAllHooks": true }')
    expect(install("claude-code", box).error).toContain("disableAllHooks")
  })

  test.each([["{ not json"], ['{ "a": 1, }'], ["// comment\n{}"], ["[]"], ['{ "hooks": [] }'], ['{ "hooks": { "PostToolUse": {} } }']])(
    "refuses %p without touching anything",
    (content) => {
      const box = sandbox()
      put(paths(box).claude, content)
      expect(() => install("claude-code", box)).toThrow(/Nothing was changed/)
      expect(read(paths(box).claude)).toBe(content)
      expect(existsSync(path.join(box.home, "backups"))).toBe(false)
    },
  )

  test("a file that does not parse shows up in status, not as a crash", () => {
    const box = sandbox()
    put(paths(box).claude, "{ not json")
    expect(status("claude-code", box)).toMatchObject({ installed: "no", error: expect.stringContaining("could not be parsed") })
  })
})

describe("OpenCode", () => {
  test("installs a plugin file and leaves the config alone", () => {
    const box = sandbox()
    const config = '// mine\n{ "plugins": ["other"] }\n'
    put(paths(box).opencode, config)
    expect(install("opencode", box)).toMatchObject({ installed: "yes", configPath: paths(box).shim, error: null })
    expect(read(paths(box).opencode)).toBe(config)
    expect(read(paths(box).shim)).toContain(JSON.stringify(box.home))
    const shim = read(paths(box).shim)
    install("opencode", box)
    expect(read(paths(box).shim)).toBe(shim)
    expect(uninstall("opencode", box).installed).toBe("no")
    expect(existsSync(paths(box).shim)).toBe(false)
  })

  test("removes only the old plugin's entry, keeping comments and trailing commas", () => {
    const box = sandbox()
    const file = paths(box).opencode
    put(file, fixture("opencode.jsonc"))
    expect(status("opencode", box).installed).toBe("legacy")
    uninstall("opencode", box)
    expect(read(file)).toBe(fixture("opencode.jsonc"))

    expect(install("opencode", box).installed).toBe("yes")
    const expected = fixture("opencode.jsonc").replace(/ {4}\{\n {6}"package"[\s\S]*?\n {4}\},\n/, "")
    expect(expected).not.toContain("MeatFirewall")
    expect(read(file)).toBe(expected)
    expect(() => parse(read(file), { comments: true })).not.toThrow()
    expect(backupsOf(box, "opencode")).toEqual([fixture("opencode.jsonc")])
  })

  test("knows the old plugin by its package.json, by name and by relative path", () => {
    const box = sandbox()
    const checkout = path.join(box.userHome, "code", "renamed")
    put(path.join(checkout, "package.json"), '{ "name": "meatfirewall" }')
    const config = path.join(box.userHome, ".config", "opencode", "opencode.json")
    for (const entry of [checkout, `file://${checkout}`, "../../code/renamed", "meatfirewall@latest"]) {
      put(config, JSON.stringify({ plugins: [entry, "keep"] }))
      expect(status("opencode", box).installed).toBe("legacy")
      install("opencode", box)
      expect(JSON.parse(read(config)).plugins).toEqual(["keep"])
    }
  })

  test("will not overwrite or delete a plugin file it did not write", () => {
    const box = sandbox()
    put(paths(box).shim, "export default {}\n")
    expect(status("opencode", box)).toMatchObject({ installed: "no", error: expect.stringContaining("not written by MeatFirewall") })
    expect(() => install("opencode", box)).toThrow()
    uninstall("opencode", box)
    expect(read(paths(box).shim)).toBe("export default {}\n")
  })

  test("writes nothing when the config cannot be parsed", () => {
    const box = sandbox()
    put(paths(box).opencode, "{ broken")
    expect(() => install("opencode", box)).toThrow(/could not be parsed/)
    expect(existsSync(paths(box).shim)).toBe(false)
  })

  test("an older plugin file of ours is outdated and upgraded", () => {
    const box = sandbox()
    put(paths(box).shim, "// meatfirewall-opencode-shim v0\n")
    expect(status("opencode", box).installed).toBe("outdated")
    expect(upgrade("opencode", box).installed).toBe("yes")
  })
})

describe("Antigravity", () => {
  test("writes the plugin, is idempotent, and uninstall removes what it made", () => {
    const box = sandbox()
    mkdirSync(path.join(box.userHome, ".gemini", "config"), { recursive: true })
    expect(status("antigravity", box)).toMatchObject({ detected: true, installed: "no" })
    expect(install("antigravity", box).installed).toBe("yes")
    const dir = path.dirname(paths(box).agy)
    expect(readdirSync(dir).sort()).toEqual(["hooks.json", "plugin.json"])
    expect(JSON.parse(read(path.join(dir, "plugin.json"))).name).toBe("meatfirewall")
    const hooks = read(paths(box).agy)
    install("antigravity", box)
    expect(read(paths(box).agy)).toBe(hooks)
    expect(uninstall("antigravity", box).installed).toBe("no")
    expect(existsSync(dir)).toBe(false)
  })

  test("the installed command answers {} with and without the script", () => {
    const box = sandbox()
    install("antigravity", box)
    const command: string = JSON.parse(read(paths(box).agy))["meatfirewall-session"].SessionStart[0].command
    expect(shell(box, command, "{}").stdout).toBe("{}\n")
    spawnSync("/bin/mv", [hookPath(box.home), `${hookPath(box.home)}.gone`])
    expect(shell(box, command, "{}").stdout).toBe("{}\n")
  })

  test("replaces the old hooks, keeps other groups, and re-enables the plugin", () => {
    const box = sandbox()
    put(paths(box).agy, fixture("antigravity-hooks.legacy.json"))
    put(path.join(path.dirname(paths(box).agy), "plugin.json"), '{ "name": "meatfirewall", "logo": "logo.svg" }\n')
    const config =
      '{\n  "plugins": {\n    "meatfirewall": { "enabled": false },\n    "other": { "enabled": false }\n  },\n  "userSettings": { "a": 1 }\n}\n'
    put(paths(box).agyConfig, config)
    expect(status("antigravity", box)).toMatchObject({ installed: "legacy", error: expect.stringContaining("disabled") })
    uninstall("antigravity", box)
    expect(read(paths(box).agy)).toBe(fixture("antigravity-hooks.legacy.json"))

    expect(install("antigravity", box)).toMatchObject({ installed: "yes", error: null })
    const after = JSON.parse(read(paths(box).agy))
    expect(read(paths(box).agy)).not.toContain("antigravity-hook.mjs")
    expect(after["someone-elses"]).toBeDefined()
    expect(read(paths(box).agyConfig)).toBe(config.replace('"meatfirewall": { "enabled": false }', '"meatfirewall": { "enabled": true }'))
    expect(read(path.join(path.dirname(paths(box).agy), "plugin.json"))).toContain('"logo"')

    uninstall("antigravity", box)
    expect(Object.keys(JSON.parse(read(paths(box).agy)))).toEqual(["someone-elses"])
  })

  test("refuses a hooks file that does not parse", () => {
    const box = sandbox()
    put(paths(box).agy, "{ broken")
    expect(() => install("antigravity", box)).toThrow(/Nothing was changed/)
    expect(read(paths(box).agy)).toBe("{ broken")
    expect(existsSync(hookPath(box.home))).toBe(false)
  })
})

describe("safety", () => {
  // Only the guard itself sees the real paths here, and it reads and writes nothing in them.
  test("knows the real home even though $HOME is a temp folder", () => {
    const box = sandbox()
    expect(accountHome()).not.toBe(box.userHome)
    expect(accountHome()).not.toBe(process.env.HOME!)
    for (const p of ["", ".local/share/meatfirewall", ".claude", ".gemini/config", ".config/opencode"]) {
      expect(() => assertSafeHome(path.join(accountHome(), p))).toThrow(/real folder/)
    }
    expect(() => assertSafeHome(box.userHome, box.home)).not.toThrow()
  })

  // A temp folder stands in for a real one, so a broken guard could not harm anything.
  test.each(CAPTURE_AGENTS)("%s refuses a protected or relative folder", (agent) => {
    const box = sandbox()
    const protectedBox = sandbox()
    alsoProtected.add(protectedBox.root)
    try {
      for (const ctx of [
        { userHome: protectedBox.userHome, home: box.home },
        { userHome: box.userHome, home: protectedBox.home },
      ]) {
        expect(() => status(agent, ctx)).toThrow(/real folder/)
        expect(() => install(agent, ctx)).toThrow(/real folder/)
        expect(() => uninstall(agent, ctx)).toThrow(/real folder/)
      }
      expect(() => install(agent, { userHome: "", home: box.home })).toThrow(/absolute/)
    } finally {
      alsoProtected.delete(protectedBox.root)
    }
  })

  test("nothing in capture/ looks up the home folder by itself", () => {
    const dir = path.join(import.meta.dir, "../../src/capture")
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".ts") && n !== "guard.ts")) {
      expect(read(path.join(dir, name))).not.toMatch(/homedir\(|process\.env\.HOME|userInfo\(/)
    }
  })
})
