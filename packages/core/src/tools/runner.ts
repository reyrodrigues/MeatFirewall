/**
 * Finds gh, glab, git and the coding agents, also when the app was started from Finder with a bare
 * PATH, and runs them.
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, basename, isAbsolute, join, win32 } from "node:path"
import { AppError, type Output, type Settings } from "@meatfirewall/shared"
import type { ToolRunner } from "../ports.ts"
import { readLogins, type GitLabLogin } from "../gitlab/auth.ts"
import { classifyGlab } from "../gitlab/errors.ts"
import { classifyGh } from "../github/errors.ts"
import { exec } from "./exec.ts"
import { redact } from "./redact.ts"

export type Tool = Parameters<ToolRunner["resolve"]>[0]
export type ToolOverrides = Settings["toolPaths"]
export type ToolsStatus = Output<"tools.status">

export interface ToolRunnerOptions {
  /** Settings.toolPaths, read on every resolve. */
  overrides?: () => ToolOverrides
  home?: string
  env?: Record<string, string | undefined>
  loginShellTimeoutMs?: number
  /** Test seams. */
  wellKnownDirs?: string[]
  stubPaths?: string[]
  xcodeSelect?: string
}

export interface MeatToolRunner extends ToolRunner {
  /** The `tools.status` answer: path, version and, for gh, the signed-in login. */
  status(opts?: { recheck?: boolean }): Promise<ToolsStatus>
}

/** What `tools.status` reports. */
const TOOLS: ToolsStatus["tools"][number]["name"][] = ["gh", "glab", "git", "opencode", "agy", "claude", "codex"]
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
const GH_TOKEN_ENVS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
const GLAB_TOKEN_ENVS = ["GITLAB_TOKEN", "GL_TOKEN"]
const GIT_EXEC_ENVS = [
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_EXTERNAL_DIFF",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
]
const AGENT_TOOLS = new Set<Tool>(["claude", "agy", "codex", "opencode"])
const ALLOWED_AGENT_ENV =
  /^(?:USER|LOGNAME|SHELL|LANG|LC_[A-Z0-9_]+|TERM|TMPDIR|TEMP|TMP|XDG_[A-Z0-9_]+|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(?:HTTP|HTTPS|NO)_PROXY|(?:http|https|no)_proxy|SYSTEMROOT|COMSPEC|APPDATA|LOCALAPPDATA|USERPROFILE|PATHEXT|CLAUDE_CONFIG_DIR|CODEX_HOME|OPENCODE_CONFIG_DIR|GEMINI_CONFIG_DIR)$/i

const windows = process.platform === "win32"

/** An override must be an absolute path whose filename matches the tool itself. */
export function isValidToolOverride(tool: Tool, override: string): boolean {
  const trimmed = override.trim()
  if (!trimmed || trimmed.includes("\0")) return false
  if (!isAbsolute(trimmed) && !/^~(?=[\\/])/.test(trimmed)) return false
  const name = basename(trimmed)
  return windows ? name.toLowerCase() === `${tool}.exe` : name === tool
}

/** Where Windows installers, winget, Scoop and Chocolatey put programs. */
export function windowsDirs(home: string, env: Record<string, string | undefined>): string[] {
  const under = (base: string | undefined, ...dirs: string[]) => (base ? dirs.map((d) => win32.join(base, d)) : [])
  return [
    ...under(env.ProgramFiles, "GitHub CLI", "glab", "Git\\cmd"),
    ...under(env.LOCALAPPDATA, "Microsoft\\WinGet\\Links", "Programs\\Git\\cmd", "Programs\\GitHub CLI"),
    ...under(home, "scoop\\shims", ".local\\bin", ".bun\\bin", ".opencode\\bin"),
    ...under(env.ProgramData, "chocolatey\\bin"),
  ]
}

/** Windows calls it "Path"; only `process.env` itself does not mind. A child must not get two. */
export const withoutPath = (env: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"))

export function defaultWellKnownDirs(home: string): string[] {
  if (windows) return windowsDirs(home, process.env)
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...[
      ".local/bin",
      ".bun/bin",
      ".opencode/bin",
      "bin",
      ".volta/bin",
      ".npm-global/bin",
      ".asdf/shims",
      ".local/share/mise/shims",
      ".nix-profile/bin",
    ].map((d) => join(home, d)),
    "/run/current-system/sw/bin",
    "/nix/var/nix/profiles/default/bin",
    "/opt/local/bin",
  ]
}

const splitPath = (p: string | undefined): string[] => (p ?? "").split(delimiter).filter((d) => isAbsolute(d))

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface ToolsStatusOptions {
  recheck?: boolean
  timeoutMs?: number
  overrideOf?: (tool: Tool) => string | undefined
  onError?: (tool: Tool, err: unknown) => string
  gitlabLogins?: () => Promise<GitLabLogin[]>
  checkGhAuth?: () => Promise<{ login: string | null; ok: boolean; detail: string | null }>
}

/** Shared `tools.status` probe used by both the server handler and `MeatToolRunner.status()`. */
export async function checkToolsStatus(runner: ToolRunner, opts: ToolsStatusOptions = {}): Promise<ToolsStatus> {
  if (opts.recheck) runner.reset()
  let ghLogin: string | null = null
  const tools = await Promise.all(
    TOOLS.map(async (name): Promise<ToolsStatus["tools"][number]> => {
      let path: string | null = null
      try {
        path = (await runner.resolve(name)) ?? null
        if (!path) {
          const override = opts.overrideOf?.(name)
          return {
            name,
            path: null,
            version: null,
            ok: false,
            detail: override ? `Configured path is not a working program: ${override}` : "Not found",
          }
        }
        const { stdout } = await runner.run(name, ["--version"], { timeoutMs: opts.timeoutMs ?? 10_000, maxBytes: 64 * 1024 })
        const version = stdout.match(/\d+\.\d+(?:\.\d+)?[\w.+-]*/)?.[0] ?? (stdout.trim().split("\n")[0] || null)
        return { name, path, version, ok: true, detail: null }
      } catch (err) {
        const detail = opts.onError ? opts.onError(name, err) : (err as Error).message
        return { name, path, version: null, ok: false, detail }
      }
    }),
  )
  const gh = tools.find((t) => t.name === "gh")!
  if (gh.ok) {
    if (opts.checkGhAuth) {
      const auth = await opts.checkGhAuth()
      ghLogin = auth.login
      gh.ok = auth.ok
      gh.detail = auth.detail
    } else {
      try {
        const { stdout } = await runner.run("gh", ["api", "--hostname", "github.com", "user", "--jq", ".login"], { timeoutMs: 15_000 })
        ghLogin = stdout.trim() || null
      } catch (err) {
        const typed = classifyGh(err)
        if (typed.code === "gh_unauthenticated") {
          gh.ok = false
          gh.detail = "Not signed in. Run `gh auth login` in a terminal."
        } else {
          // gh itself works; being offline is not a setup problem.
          gh.ok = typed.code === "offline" || typed.code === "network" || typed.code === "timeout"
          gh.detail = `Could not check sign-in: ${typed.message}`
        }
      }
    }
  }
  const glab = tools.find((t) => t.name === "glab")!
  let gitlabLogins: GitLabLogin[] = []
  if (glab.ok) {
    try {
      gitlabLogins = await (opts.gitlabLogins ? opts.gitlabLogins() : readLogins(runner))
      if (!gitlabLogins.some((l) => l.login)) {
        glab.ok = false
        glab.detail = "Not signed in. Run `glab auth login` in a terminal."
      }
    } catch (err) {
      glab.detail = `Could not check sign-in: ${classifyGlab(err).message}`
    }
  }
  return { tools, ghLogin, gitlabLogins }
}

export function createToolRunner(options: ToolRunnerOptions = {}): MeatToolRunner {
  const env = options.env ?? process.env
  const home = options.home ?? env.HOME ?? homedir()
  const wellKnown = options.wellKnownDirs ?? defaultWellKnownDirs(home)
  const stubs = options.stubPaths ?? (process.platform === "darwin" ? ["/usr/bin/git"] : [])
  const xcodeSelect = options.xcodeSelect ?? "/usr/bin/xcode-select"
  const overrideOf = (tool: Tool): string | undefined => {
    const value = options.overrides?.()[tool]?.trim()
    return value ? value.replace(/^~(?=[\\/]|$)/, home) : undefined
  }

  const found = new Map<Tool, { override: string | undefined; path: Promise<string | undefined> }>()
  let loginDirs: Promise<string[]> | undefined
  let devTools: Promise<boolean> | undefined

  const defaultCwd = () => (existsSync(home) ? home : tmpdir())

  /** macOS ships /usr/bin/git as a stub that opens an install dialog when run without developer tools. */
  function developerToolsInstalled(): Promise<boolean> {
    devTools ??= exec(xcodeSelect, ["-p"], { env: { HOME: home }, timeoutMs: 5000, label: "xcode-select" })
      .then((r) => r.code === 0 && existsSync(join(r.stdout.trim(), "usr/bin/git")))
      .catch(() => false)
    return devTools
  }

  async function usable(path: string): Promise<boolean> {
    if (!isExecutableFile(path)) return false
    let real = path
    try {
      real = realpathSync(path)
    } catch {
      /* keep path */
    }
    return stubs.includes(path) || stubs.includes(real) ? developerToolsInstalled() : true
  }

  /** PATH as the person's login shell sets it. Read once; empty when the shell fails or hangs. */
  function loginShellDirs(): Promise<string[]> {
    loginDirs ??= (async () => {
      // Programs started from the Start menu already have the whole PATH.
      if (windows) return []
      const shell = env.SHELL && isAbsolute(env.SHELL) && isExecutableFile(env.SHELL) ? env.SHELL : "/bin/zsh"
      if (!isExecutableFile(shell)) return []
      let stdout = ""
      try {
        // `env` prints a colon-separated PATH even from shells (fish) where $PATH is a list.
        const shellEnv: Record<string, string | undefined> = { ...env, HOME: home, TERM: "dumb" }
        for (const key of [...GH_TOKEN_ENVS, ...GLAB_TOKEN_ENVS]) delete shellEnv[key]
        ;({ stdout } = await exec(shell, ["-ilc", "echo; echo __MF_ENV__; /usr/bin/env; echo __MF_END__"], {
          cwd: defaultCwd(),
          env: shellEnv,
          timeoutMs: options.loginShellTimeoutMs ?? 3000,
          maxBytes: 4 * 1024 * 1024,
          label: "login shell",
        }))
      } catch (err) {
        const partial = err instanceof AppError ? err.details?.stdout : undefined
        if (typeof partial === "string") stdout = partial
      }
      const start = stdout.indexOf("__MF_ENV__\n")
      const end = stdout.indexOf("__MF_END__", start)
      if (start < 0 || end < 0) return []
      const line = stdout
        .slice(start, end)
        .split("\n")
        .find((l) => l.startsWith("PATH="))
      return splitPath(line?.slice("PATH=".length))
    })()
    return loginDirs
  }

  async function locate(tool: Tool, override: string | undefined): Promise<string | undefined> {
    // Only real programs: Windows runs a .cmd through its shell, which would read arguments as commands.
    const file = windows ? `${tool}.exe` : tool
    // A configured path that does not work is reported as missing, never silently replaced.
    if (override) return isAbsolute(override) && isValidToolOverride(tool, override) && (await usable(override)) ? override : undefined
    for (const dir of [...splitPath(env.PATH), ...wellKnown]) {
      const candidate = join(dir, file)
      if (await usable(candidate)) return candidate
    }
    for (const dir of await loginShellDirs()) {
      const candidate = join(dir, file)
      if (await usable(candidate)) return candidate
    }
    return undefined
  }

  function resolve(tool: Tool): Promise<string | undefined> {
    const override = overrideOf(tool)
    const hit = found.get(tool)
    if (hit && hit.override === override) return hit.path
    const path = locate(tool, override)
    found.set(tool, { override, path })
    return path
  }

  async function childEnv(tool: Tool, path: string): Promise<Record<string, string | undefined>> {
    const git = tool === "git" ? path : await resolve("git")
    // The coding agents may need node and friends from the person's own setup.
    const shell = ["opencode", "agy", "claude", "codex"].includes(tool) ? await loginShellDirs() : []
    const dirs = [
      dirname(path),
      ...(git ? [dirname(git)] : []),
      ...splitPath(env.PATH),
      ...shell,
      ...wellKnown,
      ...(windows ? [] : SYSTEM_DIRS),
    ]
    const base = AGENT_TOOLS.has(tool)
      ? Object.fromEntries(Object.entries(withoutPath(env)).filter(([k]) => ALLOWED_AGENT_ENV.test(k)))
      : withoutPath(env)
    const child: Record<string, string | undefined> = {
      ...base,
      HOME: home,
      PATH: [...new Set(dirs)].join(delimiter),
      GH_PAGER: "cat",
      PAGER: "cat",
      NO_COLOR: "1",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GLAB_NO_PROMPT: "1",
      GLAB_CHECK_UPDATE: "false",
      GLAB_SEND_TELEMETRY: "false",
      GIT_TERMINAL_PROMPT: "0",
    }
    // Debug output can contain tokens; the others redirect gh, glab or git somewhere else.
    for (const key of [
      "GH_DEBUG",
      "DEBUG",
      "GH_HOST",
      "GH_REPO",
      "GH_FORCE_TTY",
      "GLAB_DEBUG",
      "GLAB_DEBUG_HTTP",
      "GITLAB_HOST",
      "GITLAB_URI",
      "GL_HOST",
      "GITLAB_REPO",
      "GITLAB_GROUP",
      "CLICOLOR_FORCE",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_TRACE",
      "GIT_TRACE_CURL",
      ...GIT_EXEC_ENVS,
    ])
      delete child[key]
    if (tool !== "gh") for (const key of GH_TOKEN_ENVS) delete child[key]
    if (tool !== "glab") for (const key of GLAB_TOKEN_ENVS) delete child[key]
    return child
  }

  const run: ToolRunner["run"] = async (tool, args, opts = {}) => {
    if (opts.signal?.aborted) throw new AppError("aborted", "Stopped")
    const path = await resolve(tool)
    if (!path) {
      const override = overrideOf(tool)
      throw new AppError(
        "tool_missing",
        override
          ? `The configured path for ${tool} is not a working program: ${override}`
          : `${tool} was not found. Install it, or set its path in Settings.`,
        { tool },
      )
    }
    if (opts.cwd && !existsSync(opts.cwd)) throw new AppError("not_found", `Folder not found: ${opts.cwd}`)
    const result = await exec(path, args, {
      ...opts,
      cwd: opts.cwd ?? defaultCwd(),
      env: { ...(await childEnv(tool, path)), ...opts.env },
      label: tool,
    }).catch((err) => {
      if (err instanceof AppError && err.code === "tool_missing") found.delete(tool)
      // Partial output is only for the login shell; do not let it travel with the error.
      if (err instanceof AppError && err.code === "timeout") throw new AppError("timeout", err.message, { tool })
      throw err
    })
    if (result.code !== 0 && !opts.anyExit) {
      const stderr = redact(result.stderr).slice(0, 4000)
      const first = stderr
        .split("\n")
        .find((l) => l.trim())
        ?.trim()
      throw new AppError(
        tool === "gh" || tool === "glab" ? "github" : "internal",
        `${tool} failed${first ? `: ${first.slice(0, 500)}` : ""}`,
        {
          tool,
          exitCode: result.code,
          stderr,
          stdout: redact(result.stdout).slice(0, 4000),
        },
      )
    }
    return result
  }

  function reset(): void {
    found.clear()
    loginDirs = undefined
    devTools = undefined
  }

  const self: ToolRunner = { resolve, run, reset }
  return {
    ...self,
    status: (opts = {}) => checkToolsStatus(self, { recheck: opts.recheck, overrideOf }),
  }
}
