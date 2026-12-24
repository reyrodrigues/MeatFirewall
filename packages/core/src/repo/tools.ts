// Read-only repo access for the reviewer model (plan §4.7). Everything is read from
// git objects at the PR's head commit, never from the working folder, so untracked
// files are out of reach and a symlink cannot lead outside the repository. Without
// the commit locally, read_file asks GitHub and search is unavailable. Commands run
// as argument arrays; model input only ever follows an option that takes a value,
// or is matched in this process.
import { AppError, type LlmTool } from "@meatfirewall/shared"
import type { GitHub, PRKey, ToolRunner } from "../ports.ts"
import { checkRepoPath, isSecretPath } from "./paths.ts"

export const MAX_RESULT_CHARS = 60_000
const MAX_BLOB_BYTES = 2_000_000
const MAX_TREE_BYTES = 32_000_000
const MAX_GREP_BYTES = 4_000_000
const MAX_LIST = 500
const MAX_MATCHES = 200
const TIMEOUT_MS = 10_000

export interface RepoToolsDeps {
  runner: ToolRunner
  github: GitHub
  pr: PRKey
  headSha: string
  /** The PR's local checkout, if known. */
  directory?: string
}

export interface ToolResult {
  content: string
  isError?: boolean
}

export interface RepoTools {
  definitions: LlmTool[]
  /** Never throws except when `signal` is aborted. */
  run(name: string, input: unknown, signal?: AbortSignal): Promise<ToolResult>
}

interface Entry {
  mode: string
  oid: string
  size: number
}

const isRegular = (e: Entry) => e.mode === "100644" || e.mode === "100755"

export const REPO_TOOL_DEFINITIONS: LlmTool[] = [
  {
    name: "read_file",
    description: "Read a file of the repository as it is at the pull request's head commit.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the repository root" },
        offset: { type: "integer", description: "First line to return, from 1" },
        limit: { type: "integer", description: "Number of lines to return" },
      },
      required: ["path"],
    },
  },
  {
    name: "grep",
    description: "Search file contents at the pull request's head commit with an extended regular expression.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        glob: { type: "string", description: "Only search paths matching this glob, such as src/**/*.ts" },
        ignore_case: { type: "boolean" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    description: "List files at the pull request's head commit whose path matches a glob, such as **/*.test.ts.",
    inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
  },
]

const fail = (content: string): ToolResult => ({ content, isError: true })

const clip = (text: string): string => (text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[... cut off ...]` : text)

export function createRepoTools(deps: RepoToolsDeps): RepoTools {
  const sha = deps.headSha
  const validSha = /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)
  const at = `at PR head ${sha.slice(0, 10)}`
  let local: Promise<boolean> | undefined
  let tree: Promise<Map<string, Entry>> | undefined
  let visiblePaths: Promise<string[]> | undefined
  const singleEntries = new Map<string, Promise<Entry | undefined>>()

  const git = async (args: string[], signal?: AbortSignal, maxBytes?: number) => {
    const res = await deps.runner.run("git", ["--no-replace-objects", "--literal-pathspecs", "-c", "core.quotepath=false", ...args], {
      cwd: deps.directory,
      timeoutMs: TIMEOUT_MS,
      signal,
      maxBytes,
    })
    return res.stdout
  }

  const parseEntry = (record: string): { path: string; entry: Entry } | undefined => {
    const tab = record.indexOf("\t")
    if (tab < 0) return undefined
    const [mode, type, oid, size] = record.slice(0, tab).split(/ +/)
    if (type !== "blob" || !mode || !oid) return undefined
    return { path: record.slice(tab + 1), entry: { mode, oid, size: Number(size) || 0 } }
  }

  const hasCommit = (signal?: AbortSignal): Promise<boolean> => {
    if (!deps.directory || !validSha) return Promise.resolve(false)
    local ??= git(["cat-file", "-e", `${sha}^{commit}`], signal).then(
      () => true,
      () => {
        // Not cached: the commit may be fetched later, and an abort says nothing about it.
        local = undefined
        return false
      },
    )
    return local
  }

  const loadTree = (signal?: AbortSignal): Promise<Map<string, Entry>> => {
    tree ??= git(["ls-tree", "-r", "-z", "-l", "--full-tree", sha], signal, MAX_TREE_BYTES).then((out) => {
      const map = new Map<string, Entry>()
      for (const record of out.split("\0")) {
        const parsed = parseEntry(record)
        if (parsed) map.set(parsed.path, parsed.entry)
      }
      return map
    })
    tree.catch(() => (tree = undefined))
    return tree
  }

  /** Look up one file without dumping the full tree unless it is already loaded (or the path starts with "-"). */
  const lookupEntry = (path: string, signal?: AbortSignal): Promise<Entry | undefined> => {
    if (tree || path.startsWith("-")) return loadTree(signal).then((m) => m.get(path))
    let pending = singleEntries.get(path)
    if (!pending) {
      pending = git(["ls-tree", "-z", "-l", "--full-tree", sha, "--", path], signal, 64 * 1024).then((out) => {
        for (const record of out.split("\0")) {
          const parsed = parseEntry(record)
          if (parsed && parsed.path === path) return parsed.entry
        }
        return undefined
      })
      singleEntries.set(path, pending)
      pending.catch(() => {
        if (singleEntries.get(path) === pending) singleEntries.delete(path)
      })
    }
    return pending
  }

  /** Regular files that may be shown to the model (cached per RepoTools instance). */
  const visible = (signal?: AbortSignal): Promise<string[]> => {
    visiblePaths ??= loadTree(signal).then((m) =>
      [...m].filter(([path, e]) => isRegular(e) && checkRepoPath(path).ok).map(([path]) => path),
    )
    visiblePaths.catch(() => (visiblePaths = undefined))
    return visiblePaths
  }

  const matcher = (pattern: unknown): ((path: string) => boolean) | undefined => {
    if (typeof pattern !== "string" || !pattern || pattern.length > 200) return undefined
    const glob = new Bun.Glob(pattern)
    return (path) => glob.match(path)
  }

  const readFile = async (input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> => {
    const check = checkRepoPath(input.path)
    if (!check.ok) return fail(check.reason)
    const path = check.path
    let text: string | undefined
    if (await hasCommit(signal)) {
      const entry = await lookupEntry(path, signal)
      if (!entry) return fail(`No file "${path}" ${at}.`)
      if (entry.mode === "120000") return fail(`"${path}" is a symbolic link and is not followed.`)
      if (!isRegular(entry)) return fail(`"${path}" is not a regular file.`)
      if (entry.size > MAX_BLOB_BYTES) return fail(`"${path}" is too large to read (${entry.size} bytes).`)
      text = await git(["cat-file", "blob", entry.oid], signal, MAX_BLOB_BYTES + 1024)
    } else {
      // The path becomes part of a URL here.
      if (/[?#%]/.test(path)) return fail("This path cannot be read through its host.")
      text = await deps.github.readFileAt(deps.pr, sha, path)
      if (text === undefined) return fail(`No file "${path}" ${at}.`)
      if (text.length > MAX_BLOB_BYTES) return fail(`"${path}" is too large to read.`)
    }
    if (text.includes("\0")) return fail(`"${path}" is a binary file.`)
    const lines = text.split("\n")
    if (lines.at(-1) === "") lines.pop()
    const offset = Math.max(1, Math.trunc(Number(input.offset)) || 1)
    const limit = Math.max(1, Math.trunc(Number(input.limit)) || lines.length || 1)
    const shown = lines.slice(offset - 1, offset - 1 + limit)
    const body = shown.map((l, i) => `${offset + i}\t${l}`).join("\n")
    return { content: clip(`${path} ${at} (${lines.length} lines)\n${body}`) }
  }

  const glob = async (input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> => {
    const match = matcher(input.pattern)
    if (!match) return fail("A glob pattern of at most 200 characters is required.")
    if (!(await hasCommit(signal)))
      return fail("Listing files is unavailable: the PR's head commit is not in a local checkout. read_file still works.")
    const paths = (await visible(signal)).filter(match)
    if (paths.length === 0) return { content: `No files match ${at}.` }
    const more = paths.length > MAX_LIST ? `\n[${paths.length - MAX_LIST} more not shown]` : ""
    return { content: clip(`Files ${at}:\n${paths.slice(0, MAX_LIST).join("\n")}${more}`) }
  }

  /** Why `git grep` failed, without the checkout's place on this machine. */
  const searchFailure = (err: unknown): string => {
    const e = err instanceof AppError ? err : undefined
    if (e?.code === "timeout") return `The search ${at} timed out. Narrow it with a glob or a more specific pattern.`
    if (e?.details?.reason === "output_too_large") return `The search ${at} found too many matches to return. Narrow the pattern.`
    const stderr = typeof e?.details?.stderr === "string" ? e.details.stderr : ""
    const cause = stderr
      .split("\n")
      .find((l) => l.trim())
      ?.trim()
      .replaceAll(deps.directory!, ".")
    return `The search ${at} failed${cause ? `: ${cause.slice(0, 300)}` : e?.details?.exitCode === undefined ? ` (${e?.code ?? "error"}).` : ". Check that the pattern is a valid extended regular expression."}`
  }

  const narrowPathspecs = (matched: string[], totalVisible: number): string[] => {
    if (matched.length >= totalVisible) return [":/"]
    const MAX_SPECS = 200
    const MAX_SPEC_CHARS = 32_000
    const asSpecs = (items: string[]) => {
      if (items.length === 0 || items.length > MAX_SPECS) return undefined
      let chars = 0
      const out: string[] = []
      for (const item of items) {
        const spec = `:(top,literal)${item}`
        chars += spec.length
        if (chars > MAX_SPEC_CHARS) return undefined
        out.push(spec)
      }
      return out
    }
    const direct = asSpecs(matched)
    if (direct) return direct
    const dirs = new Set<string>()
    for (const p of matched) {
      const slash = p.lastIndexOf("/")
      if (slash < 0) return [":/"]
      dirs.add(p.slice(0, slash))
    }
    return asSpecs([...dirs]) ?? [":/"]
  }

  const grep = async (input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> => {
    const pattern = input.pattern
    if (typeof pattern !== "string" || !pattern || pattern.length > 500 || /[\0\r\n]/.test(pattern))
      return fail("A single-line pattern of at most 500 characters is required.")
    const hasGlob = input.glob !== undefined && input.glob !== ""
    const match = hasGlob ? matcher(input.glob) : () => true
    if (!match) return fail("The glob is not valid.")
    if (!(await hasCommit(signal)))
      return fail("Search is unavailable: the PR's head commit is not in a local checkout. read_file still works.")
    const allVisible = await visible(signal)
    const matched = hasGlob ? allVisible.filter(match) : allVisible
    const allowed = new Set(matched)
    const none: ToolResult = { content: `No matches ${at}.` }
    if (allowed.size === 0) return none
    const pathspecs = narrowPathspecs(matched, allVisible.length)
    let out: string
    try {
      // From the root (":/" or ":(top,literal)..."), since the PR may have been opened from a folder inside the repository.
      out = await git(
        [
          "--no-literal-pathspecs",
          "grep",
          "--full-name",
          "-n",
          "-I",
          "-z",
          "-E",
          "--no-color",
          "--no-textconv",
          ...(input.ignore_case === true ? ["-i"] : []),
          "-e",
          pattern,
          sha,
          "--",
          ...pathspecs,
        ],
        signal,
        MAX_GREP_BYTES,
      )
    } catch (err) {
      if (signal?.aborted) throw err
      const details = err instanceof AppError ? err.details : undefined
      if (details?.exitCode === 1 || details?.code === 1) return none
      return fail(searchFailure(err))
    }
    const lines: string[] = []
    let total = 0
    // Each match is "<sha>:<path>\0<line>\0<text>\n".
    for (const m of out.matchAll(/([^\0\n]+)\0(\d+)\0([^\n]*)\n?/g)) {
      const name = m[1]!
      const path = name.startsWith(`${sha}:`) ? name.slice(sha.length + 1) : name
      if (!allowed.has(path) || isSecretPath(path)) continue
      total++
      if (lines.length < MAX_MATCHES) lines.push(`${path}:${m[2]}: ${m[3]!.slice(0, 300)}`)
    }
    if (total === 0) return none
    const more = total > lines.length ? `\n[${total - lines.length} more matches not shown]` : ""
    return { content: clip(`Matches ${at}:\n${lines.join("\n")}${more}`) }
  }

  const handlers: Record<string, (input: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>> = {
    read_file: readFile,
    grep,
    glob,
  }

  return {
    definitions: REPO_TOOL_DEFINITIONS,
    async run(name, input, signal) {
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined
      if (!handler) return fail(`There is no tool called "${name.slice(0, 40)}". The only tools are read_file, grep and glob.`)
      const args = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
      // The adapters pass arguments they could not parse as { INVALID_JSON: raw }.
      if (Object.hasOwn(args, "INVALID_JSON")) return fail("The tool arguments were not valid JSON. Send them again.")
      try {
        return await handler(args, signal)
      } catch (err) {
        if (signal?.aborted) throw new AppError("aborted", "Stopped")
        return fail(`${name} failed (${err instanceof AppError ? err.code : "error"}).`)
      }
    },
  }
}
