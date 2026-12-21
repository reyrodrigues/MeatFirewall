import { execFile } from "node:child_process"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { cacheDir } from "./registry.ts"
import type { PRDetails, PRFile, PRRecord, ReviewEvent } from "./types.ts"

const exec = promisify(execFile)
const CACHE_TTL_MS = 60_000

async function gh(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec("gh", args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GH_PAGER: "cat", NO_COLOR: "1" },
  })
  return stdout
}

async function cached<T>(pr: PRRecord, name: string, fetch: () => Promise<T>, force = false): Promise<T> {
  const file = path.join(cacheDir(pr.id), `${name}.json`)
  if (!force) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as { at: number; data: T }
      if (Date.now() - raw.at < CACHE_TTL_MS) return raw.data
    } catch {
      /* miss */
    }
  }
  const data = await fetch()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ at: Date.now(), data }))
  return data
}

/** Publish a review on the PR (approve / request changes / comment). */
export async function submitReview(pr: PRRecord, event: ReviewEvent, body: string): Promise<void> {
  const flag = event === "APPROVE" ? "--approve" : event === "REQUEST_CHANGES" ? "--request-changes" : "--comment"
  const args = ["pr", "review", String(pr.number), "-R", `${pr.owner}/${pr.repo}`, flag]
  if (body.trim()) args.push("--body", body)
  await gh(args)
}

// ---------------------------------------------------------------- identity + PR comments

let viewer: string | undefined
/** The GitHub login `gh` is signed in as (cached for the process). */
export async function viewerLogin(): Promise<string | undefined> {
  if (viewer) return viewer
  try {
    viewer = (await gh(["api", "user", "--jq", ".login"])).trim() || undefined
  } catch {
    viewer = undefined
  }
  return viewer
}

export interface IssueComment {
  id: number
  nodeId: string
  author: string
  body: string
  url: string
  createdAt: string
  updatedAt: string
}

/** Every conversation comment on the PR. */
export async function listIssueComments(pr: PRRecord): Promise<IssueComment[]> {
  const out = await gh(["api", "--paginate", `repos/${pr.owner}/${pr.repo}/issues/${pr.number}/comments?per_page=100`])
  const comments: IssueComment[] = []
  for (const page of splitJsonArrays(out) as unknown as any[][]) {
    for (const c of page) {
      comments.push({
        id: c.id,
        nodeId: c.node_id,
        author: c.user?.login ?? "",
        body: c.body ?? "",
        url: c.html_url ?? "",
        createdAt: c.created_at ?? "",
        updatedAt: c.updated_at ?? "",
      })
    }
  }
  return comments
}

/** Bodies can be ~65k characters: pass them as a JSON file, not an argument. */
async function ghJson(method: string, endpoint: string, payload: unknown): Promise<any> {
  const dir = cacheDir("_tmp")
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `req-${process.pid}-${Date.now()}.json`)
  await writeFile(file, JSON.stringify(payload))
  try {
    return JSON.parse(await gh(["api", "--method", method, endpoint, "--input", file]))
  } finally {
    await rm(file, { force: true }).catch(() => {})
  }
}

export async function createIssueComment(pr: PRRecord, body: string): Promise<IssueComment> {
  const c = await ghJson("POST", `repos/${pr.owner}/${pr.repo}/issues/${pr.number}/comments`, { body })
  return { id: c.id, nodeId: c.node_id, author: c.user?.login ?? "", body: c.body ?? "", url: c.html_url ?? "", createdAt: c.created_at ?? "", updatedAt: c.updated_at ?? "" }
}

export async function updateIssueComment(pr: PRRecord, id: number, body: string): Promise<IssueComment> {
  const c = await ghJson("PATCH", `repos/${pr.owner}/${pr.repo}/issues/comments/${id}`, { body })
  return { id: c.id, nodeId: c.node_id, author: c.user?.login ?? "", body: c.body ?? "", url: c.html_url ?? "", createdAt: c.created_at ?? "", updatedAt: c.updated_at ?? "" }
}

/** Collapse a comment as "Resolved" (issue comments have no resolve; this is GitHub's equivalent). */
export async function resolveComment(nodeId: string): Promise<void> {
  await gh([
    "api",
    "graphql",
    "-f",
    "query=mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: RESOLVED }) { minimizedComment { isMinimized } } }",
    "-f",
    `id=${nodeId}`,
  ])
}

export async function fetchDetails(pr: PRRecord, force = false): Promise<PRDetails> {
  return cached(
    pr,
    "details",
    async () => {
      const out = await gh([
        "pr",
        "view",
        pr.url,
        "--json",
        "title,body,state,headRefName,baseRefName,additions,deletions,changedFiles,author",
      ])
      const raw = JSON.parse(out)
      return {
        title: raw.title ?? "",
        body: raw.body ?? "",
        state: raw.state ?? "",
        headRef: raw.headRefName ?? "",
        baseRef: raw.baseRefName ?? "",
        author: raw.author?.login ?? "",
        additions: raw.additions ?? 0,
        deletions: raw.deletions ?? 0,
        changedFiles: raw.changedFiles ?? 0,
      } satisfies PRDetails
    },
    force,
  )
}

interface GhFile {
  filename: string
  previous_filename?: string
  status: string
  additions: number
  deletions: number
  patch?: string
}

export async function fetchFiles(pr: PRRecord, force = false): Promise<PRFile[]> {
  return cached(
    pr,
    "files",
    async () => {
      const out = await gh(["api", "--paginate", `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/files?per_page=100`])
      // --paginate concatenates JSON arrays; parse each page.
      const files: GhFile[] = []
      for (const page of splitJsonArrays(out)) files.push(...page)
      return files.map(
        (f): PRFile => ({
          path: f.filename,
          previousPath: f.previous_filename,
          status: f.status,
          additions: f.additions ?? 0,
          deletions: f.deletions ?? 0,
          patch: f.patch,
        }),
      )
    },
    force,
  )
}

/** `gh api --paginate` emits one JSON array per page, concatenated. Split them. */
function splitJsonArrays(out: string): GhFile[][] {
  const pages: GhFile[][] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "[") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "]") {
      depth--
      if (depth === 0 && start >= 0) {
        try {
          pages.push(JSON.parse(out.slice(start, i + 1)))
        } catch {
          /* skip malformed page */
        }
        start = -1
      }
    }
  }
  return pages
}

/** Full unified diff of the PR, split into per-file chunks keyed by new path. */
export async function fetchDiffByFile(pr: PRRecord, force = false): Promise<Record<string, string>> {
  return cached(
    pr,
    "diff",
    async () => {
      const out = await gh(["pr", "diff", pr.url])
      return splitDiff(out)
    },
    force,
  )
}

export function splitDiff(full: string): Record<string, string> {
  const chunks: Record<string, string> = {}
  const lines = full.split("\n")
  let current: string[] = []
  let currentPath: string | undefined
  const flush = () => {
    if (currentPath && current.length) chunks[currentPath] = current.join("\n")
    current = []
  }
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush()
      const m = line.match(/^diff --git a\/(.*) b\/(.*)$/)
      currentPath = m ? m[2] : undefined
      current.push(line)
    } else if (currentPath) {
      current.push(line)
    }
  }
  flush()
  return chunks
}

/**
 * Build a standalone unified diff for one file. Prefers the real `gh pr diff`
 * chunk; falls back to synthesizing headers around the GitHub API patch body.
 */
export function fileDiff(file: PRFile, chunks: Record<string, string>): string | undefined {
  const real = chunks[file.path]
  if (real) return real
  if (!file.patch) return undefined
  const oldPath = file.status === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`
  const newPath = file.status === "removed" ? "/dev/null" : `b/${file.path}`
  return [`diff --git a/${file.previousPath ?? file.path} b/${file.path}`, `--- ${oldPath}`, `+++ ${newPath}`, file.patch].join("\n")
}