/**
 * Status, install, uninstall and upgrade of the capture hooks, per agent. They edit only
 * MeatFirewall's own entries, and everything they need is copied into the app's data folder.
 * Folders are always passed in: nothing here looks up the home folder.
 */
import { chmodSync, existsSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { AppError, type Output } from "@meatfirewall/shared"
import { HOOK_SOURCE, renderShim } from "./assets.ts"
import { linkTarget, readIfPresent, replaceConfig, writeAtomic } from "./files.ts"
import { assertSafeHome } from "./guard.ts"
import { appendItem, member, parse, removeItem, type Node } from "./jsonc.ts"

type AgentStatus = Output<"agents.status">["agents"][number]
export type CaptureAgent = AgentStatus["agent"]
export type InstallStatus = Omit<AgentStatus, "lastEventAt">
export const CAPTURE_AGENTS: CaptureAgent[] = ["claude-code", "opencode", "antigravity"]

export interface InstallContext {
  /** The person's home folder, holding ~/.claude, ~/.config/opencode and ~/.gemini. */
  userHome: string
  /** The app's data folder, where the hook script and backups live. */
  home: string
}

interface State {
  installed: AgentStatus["installed"]
  configPath: string
  error: string | null
}

interface Installer {
  detected(ctx: InstallContext): boolean
  configPath(ctx: InstallContext): string
  state(ctx: InstallContext): State
  install(ctx: InstallContext): void
  /** Brings what is already there up to date. Never adds or enables anything. */
  refresh(ctx: InstallContext): void
  uninstall(ctx: InstallContext): void
}

// ------------------------------------------------------------------ shared

export const hookPath = (home: string) => path.join(home, "bin", "mf-hook")
const backups = (ctx: InstallContext, agent: CaptureAgent) => path.join(ctx.home, "backups", agent)
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

const scriptCurrent = (home: string): boolean => {
  const file = hookPath(home)
  return readIfPresent(file) === HOOK_SOURCE && (statSync(file).mode & 0o100) !== 0
}

/** Copies the hook script into the app's folder. Touches nothing of the person's. */
export function writeHookScript(home: string): string {
  assertSafeHome(home)
  const file = hookPath(home)
  if (!scriptCurrent(home)) writeAtomic(file, HOOK_SOURCE, 0o700)
  chmodSync(file, 0o700)
  return file
}

interface Doc {
  file: string
  /** undefined when the file does not exist. */
  before: string | undefined
  text: string
  comments: boolean
}

const EMPTY = "{}\n"

function refuse(file: string, why: string): never {
  throw new AppError("invalid_input", `${file} ${why}. Nothing was changed; fix the file and try again.`)
}

function tree(doc: Doc): Node {
  let root: Node
  try {
    root = parse(doc.text, { comments: doc.comments })
  } catch (err) {
    refuse(doc.file, `could not be parsed: ${(err as Error).message}`)
  }
  if (root.type !== "object") refuse(doc.file, "does not contain a JSON object")
  return root
}

/** Loads and checks a config. A missing or blank file reads as an empty object. */
function load(file: string, comments = false): Doc {
  const before = readIfPresent(linkTarget(file))
  const doc = { file, before, text: before === undefined || before.trim() === "" ? EMPTY : before, comments }
  tree(doc)
  return doc
}

function save(ctx: InstallContext, agent: CaptureAgent, doc: Doc): void {
  // Never create or fill a file just to hold an empty object.
  if (doc.text === EMPTY && (doc.before === undefined || doc.before.trim() === "")) return
  // Verify the edited document still parses before touching disk.
  tree(doc)
  replaceConfig(doc.file, doc.before, doc.text, backups(ctx, agent))
}

type Owner = "ours" | "legacy" | undefined

/** Today's hook scripts, run from a checkout. A same-named script of someone else's is left alone. */
function isOldScript(commandLine: string, script: string): boolean {
  if (!commandLine.includes(script)) return false
  const escaped = script.replace(/\./g, "\\.")
  const m = new RegExp(`'([^']*${escaped})'|"([^"]*${escaped})"|(\\S*${escaped})`).exec(commandLine)
  const file = m?.[1] ?? m?.[2] ?? m?.[3]
  const content = file && path.isAbsolute(file) ? readIfPresent(file) : undefined
  return content !== undefined ? content.includes("MeatFirewall hook for") : /meatfirewall/i.test(commandLine)
}

function ownerOf(handler: unknown, agent: "claude-code" | "antigravity", oldScript: string): Owner {
  const h = handler as { command?: unknown; args?: unknown } | null
  if (!h || typeof h.command !== "string") return undefined
  const args = Array.isArray(h.args) ? h.args.filter((a): a is string => typeof a === "string") : []
  const line = [h.command, ...args].join(" ")
  if (new RegExp(`/bin/mf-hook['"]?\\s+${agent}\\b`).test(line)) return "ours"
  // Arguments are passed whole, so a path with spaces is still one string there.
  const spaced = args.find((a) => a.endsWith(oldScript))
  return isOldScript(spaced ? shQuote(spaced) : line, oldScript) ? "legacy" : undefined
}

interface Found {
  event: string
  owner: "ours" | "legacy"
  matcher: unknown
  command: unknown
}

/** Where a handler sits: each step is an index into the container above it. */
type Path = number[]

/**
 * Removes the handler at `trail` (indexes from `base` down to the handler), and every
 * container that this leaves empty, stopping below `base`. Containers that were already
 * empty, or hold anything else, stay.
 */
function prune(text: string, containers: Node[], trail: Path): string {
  let level = trail.length - 1
  while (level > 0 && containers[level]!.items.length === 1) level--
  return removeItem(text, containers[level]!, trail[level]!)
}

/** Finds handlers in `{ <event>: [ { matcher?, hooks: [handler] } | handler ] }`. */
function walkEvents(
  events: Node,
  classify: (h: unknown) => Owner,
  prefix: string,
  visit: (found: Found, containers: Node[], trail: Path) => void,
): void {
  events.items.forEach(({ key, node: list }, e) => {
    if (list.type !== "array") return
    list.items.forEach((entry, g) => {
      const nested = member(entry.node, "hooks")
      const handlers = nested ? nested.node.items.map((h) => h.node) : [entry.node]
      handlers.forEach((h, i) => {
        const owner = classify(h.value)
        if (!owner) return
        const found = {
          event: `${prefix}${key}`,
          owner,
          matcher: member(entry.node, "matcher")?.node.value,
          command: (h.value as { command?: unknown }).command,
        }
        visit(found, nested ? [events, list, nested.node] : [events, list], nested ? [e, g, i] : [e, g])
      })
    })
  })
}

/** Appends a group to `<parent>.<event>`, creating what is missing. */
function addGroup(doc: Doc, parentPath: string[], event: string, group: unknown): void {
  let at: Node = tree(doc)
  const keys = [...parentPath, event]
  for (let depth = 0; depth < keys.length; depth++) {
    const found = member(at, keys[depth]!)
    if (!found) {
      const value = keys.slice(depth + 1).reduceRight<unknown>((inner, key) => ({ [key]: inner }), [group])
      doc.text = appendItem(doc.text, at, value, keys[depth])
      return
    }
    const wanted = depth === keys.length - 1 ? "array" : "object"
    if (found.node.type !== wanted) refuse(doc.file, `has "${keys.slice(0, depth + 1).join(".")}" that is not an ${wanted}`)
    at = found.node
  }
  doc.text = appendItem(doc.text, at, group)
}

/** Checks shape before editing, so an unexpected file is refused rather than half changed. */
function checkEvents(doc: Doc, events: Node | undefined, names: string[]): void {
  if (!events) return
  if (events.type !== "object") refuse(doc.file, "has hooks that are not an object")
  for (const name of names) {
    const list = member(events, name)?.node
    if (list && list.type !== "array") refuse(doc.file, `has "${name}" hooks that are not a list`)
  }
}

function stateOf(
  found: Found[],
  command: string,
  session: string,
  post: string,
  matcher: string,
  current: () => boolean,
): AgentStatus["installed"] {
  if (found.some((f) => f.owner === "legacy")) return "legacy"
  if (found.length === 0) return "no"
  const exact =
    found.length === 2 &&
    found.every((f) => f.command === command) &&
    found.some((f) => f.event === session) &&
    found.some((f) => f.event === post && f.matcher === matcher)
  return exact && current() ? "yes" : "outdated"
}

/**
 * Sets the command (and the matcher after a tool) of each handler of ours that is still there.
 * `events` is found again after every edit, since an edit moves what follows it.
 */
function refreshHandlers(doc: Doc, events: () => Node[], classify: (h: unknown) => Owner, command: string, matcher: string): void {
  for (;;) {
    let edit: { node: Node; value: string } | undefined
    for (const group of events()) {
      walkEvents(group, classify, "", (f, containers, trail) => {
        const list = containers.at(-1)!.items[trail.at(-1)!]!.node
        const have = member(list, "command")?.node
        if (f.owner !== "ours" || !have || member(list, "args")) return
        if (have.value !== command) edit ??= { node: have, value: command }
        // Grouped handlers carry their matcher one level up.
        const wrapper = containers.length > 2 ? containers.at(-2)!.items[trail.at(-2)!]!.node : undefined
        const at = f.event === "PostToolUse" && wrapper ? member(wrapper, "matcher")?.node : undefined
        if (at && at.value !== matcher) edit ??= { node: at, value: matcher }
      })
    }
    if (!edit) return
    doc.text = doc.text.slice(0, edit.node.start) + JSON.stringify(edit.value) + doc.text.slice(edit.node.end)
  }
}

// ------------------------------------------------------------------ Claude Code

const claudeFile = (ctx: InstallContext) => path.join(ctx.userHome, ".claude", "settings.json")
const claudeCommand = (home: string) => {
  const q = shQuote(hookPath(home))
  return `[ ! -f ${q} ] || /bin/sh ${q} claude-code`
}
const claudeOwner = (h: unknown) => ownerOf(h, "claude-code", "claude-hook.mjs")

function claudeHandlers(doc: Doc): Found[] {
  const hooks = member(tree(doc), "hooks")?.node
  const found: Found[] = []
  if (hooks?.type === "object") walkEvents(hooks, claudeOwner, "", (f) => found.push(f))
  return found
}

/** Removes handlers of the given kinds, one edit at a time. */
function stripClaude(doc: Doc, kinds: Owner[]): void {
  for (;;) {
    const root = tree(doc)
    const hooks = member(root, "hooks")?.node
    if (hooks?.type !== "object") return
    let target: { containers: Node[]; trail: Path } | undefined
    walkEvents(hooks, claudeOwner, "", (f, containers, trail) => {
      if (kinds.includes(f.owner)) target ??= { containers, trail }
    })
    if (!target) return
    // The root is a container too, so an emptied "hooks" goes with its last event.
    const at = root.items.findLastIndex((m) => m.key === "hooks")
    doc.text = prune(doc.text, [root, ...target.containers], [at, ...target.trail])
  }
}

const claudeState = (ctx: InstallContext, doc: Doc): State => {
  const installed = stateOf(claudeHandlers(doc), claudeCommand(ctx.home), "SessionStart", "PostToolUse", "Bash", () =>
    scriptCurrent(ctx.home),
  )
  const disabled = member(tree(doc), "disableAllHooks")?.node.value === true
  return { installed, configPath: doc.file, error: disabled ? "Hooks are turned off in Claude Code (disableAllHooks)" : null }
}

const claude: Installer = {
  detected: (ctx) => existsSync(path.join(ctx.userHome, ".claude")),
  configPath: claudeFile,
  state: (ctx) => claudeState(ctx, load(claudeFile(ctx))),
  install(ctx) {
    const doc = load(claudeFile(ctx))
    checkEvents(doc, member(tree(doc), "hooks")?.node, ["SessionStart", "PostToolUse"])
    writeHookScript(ctx.home)
    if (claudeState(ctx, doc).installed === "yes") return
    stripClaude(doc, ["ours", "legacy"])
    const command = claudeCommand(ctx.home)
    addGroup(doc, ["hooks"], "SessionStart", { hooks: [{ type: "command", command, async: true, timeout: 10 }] })
    addGroup(doc, ["hooks"], "PostToolUse", {
      matcher: "Bash",
      // No `if: "Bash(gh *)"` filter: agents chain (`cd repo && gh pr create`). The script filters itself.
      hooks: [{ type: "command", command, async: true, timeout: 20, statusMessage: "MeatFirewall: capturing PR" }],
    })
    save(ctx, "claude-code", doc)
  },
  refresh(ctx) {
    const doc = load(claudeFile(ctx))
    writeHookScript(ctx.home)
    const events = () => {
      const hooks = member(tree(doc), "hooks")?.node
      return hooks?.type === "object" ? [hooks] : []
    }
    refreshHandlers(doc, events, claudeOwner, claudeCommand(ctx.home), "Bash")
    if (doc.text !== (doc.before ?? EMPTY)) save(ctx, "claude-code", doc)
  },
  uninstall(ctx) {
    const doc = load(claudeFile(ctx))
    stripClaude(doc, ["ours"])
    save(ctx, "claude-code", doc)
  },
}

// ------------------------------------------------------------------ OpenCode

const SHIM_MARKER = "meatfirewall-opencode-shim"
const opencodeDir = (ctx: InstallContext) => path.join(ctx.userHome, ".config", "opencode")
/** OpenCode loads every .js file in this folder, so no config entry is needed. */
const shimFile = (ctx: InstallContext) => path.join(opencodeDir(ctx), "plugins", "meatfirewall.js")

const opencodeConfigs = (ctx: InstallContext): Doc[] =>
  ["opencode.json", "opencode.jsonc"]
    .map((name) => path.join(opencodeDir(ctx), name))
    .filter((file) => readIfPresent(linkTarget(file)) !== undefined)
    .map((file) => load(file, true))

/** A `plugins` entry that loads today's plugin, from a checkout or by name. */
function isOldPlugin(entry: unknown, configDir: string): boolean {
  const spec = typeof entry === "string" ? entry : (entry as { package?: unknown } | null)?.package
  if (typeof spec !== "string" || spec.startsWith("-")) return false
  let target = spec
  if (spec.startsWith("file://")) {
    try {
      target = fileURLToPath(spec)
    } catch {
      return false
    }
  } else if (spec.startsWith("./") || spec.startsWith("../")) target = path.resolve(configDir, spec)
  if (!path.isAbsolute(target)) return /^meatfirewall(@.*)?$/.test(spec)
  if (!existsSync(target)) return /^meatfirewall$/i.test(path.basename(target))
  try {
    return (JSON.parse(readIfPresent(path.join(target, "package.json")) ?? "{}") as { name?: unknown }).name === "meatfirewall"
  } catch {
    return false
  }
}

function findOldPlugin(doc: Doc): { list: Node; index: number } | undefined {
  const root = tree(doc)
  for (const key of ["plugins", "plugin"]) {
    const list = member(root, key)?.node
    if (list?.type !== "array") continue
    const index = list.items.findIndex((item) => isOldPlugin(item.node.value, path.dirname(doc.file)))
    if (index >= 0) return { list, index }
  }
  return undefined
}

const opencode: Installer = {
  detected: (ctx) => existsSync(opencodeDir(ctx)) || existsSync(path.join(ctx.userHome, ".opencode")),
  configPath: shimFile,
  state(ctx) {
    const shim = readIfPresent(shimFile(ctx))
    const legacy = opencodeConfigs(ctx).some(findOldPlugin)
    const foreign = shim !== undefined && !shim.includes(SHIM_MARKER)
    const installed = legacy ? "legacy" : shim === undefined || foreign ? "no" : shim === renderShim(ctx.home) ? "yes" : "outdated"
    return { installed, configPath: shimFile(ctx), error: foreign ? `${shimFile(ctx)} exists and was not written by MeatFirewall` : null }
  },
  install(ctx) {
    const file = shimFile(ctx)
    const before = readIfPresent(linkTarget(file))
    if (before !== undefined && !before.includes(SHIM_MARKER)) refuse(file, "exists and was not written by MeatFirewall")
    const configs = opencodeConfigs(ctx) // parsed before anything is written
    replaceConfig(file, before, renderShim(ctx.home), backups(ctx, "opencode"))
    for (const doc of configs) {
      for (let old = findOldPlugin(doc); old; old = findOldPlugin(doc)) doc.text = removeItem(doc.text, old.list, old.index)
      save(ctx, "opencode", doc)
    }
  },
  refresh(ctx) {
    const file = shimFile(ctx)
    const before = readIfPresent(linkTarget(file))
    if (before?.includes(SHIM_MARKER)) replaceConfig(file, before, renderShim(ctx.home), backups(ctx, "opencode"))
  },
  uninstall(ctx) {
    const file = shimFile(ctx)
    if (readIfPresent(file)?.includes(SHIM_MARKER)) rmSync(file, { force: true })
  },
}

// ------------------------------------------------------------------ Antigravity

const PLUGIN = "meatfirewall"
const HOOK_GROUPS = ["meatfirewall-session", "meatfirewall-pr-capture"] as const
const geminiConfig = (ctx: InstallContext) => path.join(ctx.userHome, ".gemini", "config")
const agyDir = (ctx: InstallContext) => path.join(geminiConfig(ctx), "plugins", PLUGIN)
const agyHooks = (ctx: InstallContext) => path.join(agyDir(ctx), "hooks.json")
const agyCommand = (home: string) => {
  const q = shQuote(hookPath(home))
  return `if [ -f ${q} ]; then /bin/sh ${q} antigravity; else echo '{}'; fi`
}
const agyOwner = (h: unknown) => ownerOf(h, "antigravity", "antigravity-hook.mjs")

/**
 * hooks.json is `{ group: { Event: [...] } }`. SessionStart lists handlers directly,
 * PostToolUse lists `{ matcher, hooks }`.
 */
function walkAgy(root: Node, visit: (found: Found, containers: Node[], trail: Path) => void): void {
  root.items.forEach(({ key, node: group }, at) => {
    if (group.type !== "object") return
    walkEvents(group, agyOwner, `${key}.`, (f, containers, trail) => visit(f, [root, ...containers], [at, ...trail]))
  })
}

function agyHandlers(doc: Doc): Found[] {
  const found: Found[] = []
  walkAgy(tree(doc), (f) => found.push(f))
  return found
}

/** Removes our handlers and the old ones, then whatever that leaves empty. */
function stripAgy(doc: Doc): void {
  for (;;) {
    let target: { containers: Node[]; trail: Path } | undefined
    walkAgy(tree(doc), (_f, containers, trail) => (target ??= { containers, trail }))
    if (!target) return
    doc.text = prune(doc.text, target.containers, target.trail)
  }
}

const agyManifest = () =>
  JSON.stringify(
    {
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: PLUGIN,
      displayName: "MeatFirewall",
      version: "1.0.0",
      description:
        "Captures pull requests opened with `gh pr create` or `glab mr create` and the conversation that produced them, for review in MeatFirewall.",
      category: "Developer Tools",
      keywords: ["pr", "review", "hooks"],
    },
    null,
    2,
  ) + "\n"

/** `plugins.meatfirewall.enabled` in Antigravity's own config, when it says false. */
function disabledEntry(doc: Doc): Node | undefined {
  const enabled = member(member(member(tree(doc), "plugins")?.node, PLUGIN)?.node, "enabled")?.node
  return enabled?.value === false ? enabled : undefined
}

const agyState = (ctx: InstallContext, doc: Doc): State => {
  const manifest = readIfPresent(path.join(agyDir(ctx), "plugin.json")) !== undefined
  const installed = stateOf(
    agyHandlers(doc),
    agyCommand(ctx.home),
    "meatfirewall-session.SessionStart",
    "meatfirewall-pr-capture.PostToolUse",
    "run_command",
    () => manifest && scriptCurrent(ctx.home),
  )
  const config = path.join(geminiConfig(ctx), "config.json")
  let error: string | null = null
  if (installed !== "no") {
    try {
      if (disabledEntry(load(config, true))) error = "The MeatFirewall plugin is disabled in Antigravity"
    } catch {
      /* Antigravity's own file; not ours to report */
    }
  }
  return { installed, configPath: doc.file, error }
}

const antigravity: Installer = {
  detected: (ctx) =>
    ["config", "antigravity", "antigravity-cli", "antigravity-ide"].some((d) => existsSync(path.join(ctx.userHome, ".gemini", d))),
  configPath: agyHooks,
  state: (ctx) => agyState(ctx, load(agyHooks(ctx))),
  install(ctx) {
    // Everything is read and checked before anything is written.
    const doc = load(agyHooks(ctx))
    const manifestFile = path.join(agyDir(ctx), "plugin.json")
    const manifest = readIfPresent(linkTarget(manifestFile))
    const configFile = path.join(geminiConfig(ctx), "config.json")
    const config = readIfPresent(linkTarget(configFile)) === undefined ? undefined : load(configFile, true)
    const root = tree(doc)
    for (const name of HOOK_GROUPS) {
      const group = member(root, name)?.node
      if (group) checkEvents(doc, group, ["SessionStart", "PostToolUse"])
    }
    writeHookScript(ctx.home)
    if (agyState(ctx, doc).installed !== "yes") {
      stripAgy(doc)
      const command = agyCommand(ctx.home)
      addGroup(doc, [HOOK_GROUPS[0]], "SessionStart", { type: "command", command, timeout: 10 })
      addGroup(doc, [HOOK_GROUPS[1]], "PostToolUse", { matcher: "run_command", hooks: [{ type: "command", command, timeout: 20 }] })
      replaceConfig(manifestFile, manifest, manifest ?? agyManifest(), backups(ctx, "antigravity"))
      save(ctx, "antigravity", doc)
    }
    const disabled = config && disabledEntry(config)
    if (config && disabled) {
      config.text = config.text.slice(0, disabled.start) + "true" + config.text.slice(disabled.end)
      save(ctx, "antigravity", config)
    }
  },
  refresh(ctx) {
    const doc = load(agyHooks(ctx))
    writeHookScript(ctx.home)
    const events = () => tree(doc).items.flatMap((m) => (m.node.type === "object" ? [m.node] : []))
    refreshHandlers(doc, events, agyOwner, agyCommand(ctx.home), "run_command")
    if (doc.text !== (doc.before ?? EMPTY)) save(ctx, "antigravity", doc)
  },
  uninstall(ctx) {
    const doc = load(agyHooks(ctx))
    const found = agyHandlers(doc)
    if (!found.some((f) => f.owner === "ours")) return
    // Old handlers are only replaced by an explicit install.
    if (found.some((f) => f.owner === "legacy")) refuse(doc.file, "mixes old and new MeatFirewall hooks (install again first)")
    stripAgy(doc)
    const dir = agyDir(ctx)
    const emptied = tree(doc).items.length === 0
    const onlyOurs = readdirSync(dir).every((n) => ["hooks.json", "plugin.json", "logo.svg"].includes(n))
    if (emptied && onlyOurs) {
      tree(doc)
      replaceConfig(doc.file, doc.before, doc.text, backups(ctx, "antigravity"))
      for (const name of readdirSync(dir)) rmSync(path.join(dir, name))
      rmdirSync(dir)
    } else save(ctx, "antigravity", doc)
  },
}

// ------------------------------------------------------------------ API

const INSTALLERS: Record<CaptureAgent, Installer> = { "claude-code": claude, opencode, antigravity }

function installerFor(agent: CaptureAgent, ctx: InstallContext): Installer {
  assertSafeHome(ctx.userHome, ctx.home)
  const installer = INSTALLERS[agent]
  if (!installer) throw new AppError("invalid_input", `Unknown agent "${agent}"`)
  return installer
}

export function status(agent: CaptureAgent, ctx: InstallContext): InstallStatus {
  const installer = installerFor(agent, ctx)
  const detected = installer.detected(ctx)
  try {
    return { agent, detected, ...installer.state(ctx) }
  } catch (err) {
    return {
      agent,
      detected,
      installed: "no",
      configPath: installer.configPath(ctx),
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Installs, or brings an old or legacy install up to date. Installing twice changes nothing. */
export function install(agent: CaptureAgent, ctx: InstallContext): InstallStatus {
  installerFor(agent, ctx).install(ctx)
  return status(agent, ctx)
}

/** Removes MeatFirewall's entries. Old-plugin entries are left for an explicit install to replace. */
export function uninstall(agent: CaptureAgent, ctx: InstallContext): InstallStatus {
  installerFor(agent, ctx).uninstall(ctx)
  return status(agent, ctx)
}

/**
 * Refreshes an install of ours that is out of date, at startup and so without being asked. What the
 * person removed or switched off stays that way. Does nothing for "no" or "legacy".
 */
export function upgrade(agent: CaptureAgent, ctx: InstallContext): InstallStatus {
  const current = status(agent, ctx)
  if (current.installed !== "outdated") return current
  installerFor(agent, ctx).refresh(ctx)
  return status(agent, ctx)
}
