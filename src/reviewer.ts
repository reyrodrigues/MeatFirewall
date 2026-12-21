import type { Plugin } from "@opencode/plugin"
import { fetchDetails, fetchFiles, fetchDiffByFile, fileDiff } from "./github.ts"
import { getPR, savePR } from "./registry.ts"
import { buildDigest } from "./transcripts.ts"
import { buildFileMap, loadAllTranscripts } from "./filemap.ts"
import { changedLines, chunkDiff, chunkText, isLargeFile, type DiffChunk } from "./chunks.ts"
import { renderFileHistory } from "./touches.ts"
import { readPreReview, renderBrief } from "./prereview.ts"
import { readRemoteContext, renderRemoteDigest, renderRemoteFileHistory } from "./context.ts"
import type { ChatMessage, ChunkProgress, PRFile, PRRecord } from "./types.ts"

export const REVIEWER_AGENT = "meatfirewall-reviewer"

export interface ReviewerModel {
  providerID: string
  id: string
  /** Reasoning effort / model variant, such as "high". */
  variant?: string
}

function sameModel(a: ReviewerModel | undefined, b: ReviewerModel | undefined): boolean {
  return Boolean(a && b && a.providerID === b.providerID && a.id === b.id && (a.variant ?? "") === (b.variant ?? ""))
}

function modelInput(m: ReviewerModel): ReviewerModel {
  return m.variant ? { providerID: m.providerID, id: m.id, variant: m.variant } : { providerID: m.providerID, id: m.id }
}

/** A rename with no content change: nothing to review line by line. */
export function isPureRename(file: PRFile | undefined): boolean {
  return Boolean(file && file.status === "renamed" && file.additions === 0 && file.deletions === 0)
}

const SYSTEM = `You are MeatFirewall, a meticulous code reviewer embedded in a PR review harness.

You review pull requests opened by AI coding agents. You have privileged context: the authoring agent's conversation history (its instructions, reasoning, and tool activity) is provided in <context> blocks, along with PR metadata, the diff of the file currently in focus, and a per-file history listing exactly which sessions edited that file — with the user instruction in effect, what the agent said right before each edit, and the edit itself.

Your job:
1. Explain WHY each change was made, grounded in the authoring conversation. Quote or cite the relevant part of the history when it clarifies intent.
2. Review the change itself: correctness, edge cases, security, performance, consistency with the codebase, missing tests.
3. Flag divergence between what the user asked for (in the history) and what the diff actually does. This is your most valuable signal.
4. Be concrete and concise. Reference file paths and line numbers. Separate observations (facts from history/diff) from judgments (your review opinion).

Prefer the per-file history when explaining the focused file: cite the session id and the instruction that led to each edit. If the per-file history says no captured session edited the file, treat its changes as unexplained and say so.

If the focused diff is empty or a file has no patch, say so. If the history does not explain a change, say that explicitly rather than inventing intent. When asked about a file that is not in focus, ask the reviewer to focus it or answer from the PR context you have.`

export async function registerReviewerAgent(ctx: Plugin.Context): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(REVIEWER_AGENT, (agent) => {
      agent.description = "Reviews agent-authored PRs with the authoring session history as context"
      agent.system = SYSTEM
      agent.mode = "primary"
    })
  })
}

/**
 * Authoring digest: sessions that edited PR files in full, others summarized.
 * Falls back to everything in full when no session could be linked to a file.
 */
async function authoringDigest(ctx: Plugin.Context, pr: PRRecord, files?: PRFile[]): Promise<string> {
  const [transcripts, map] = await Promise.all([loadAllTranscripts(ctx, pr), buildFileMap(ctx, pr, files).catch(() => undefined)])
  const hits = map && Object.keys(map.sessionHits).length > 0 ? map.sessionHits : undefined
  const local = buildDigest(transcripts, hits)
  if (local) return local
  // A third-party reviewer: the author's published context is the history.
  const remote = await readRemoteContext(pr.id)
  return remote ? renderRemoteDigest(remote) : "(no authoring conversation was captured for this PR)"
}

const NOT_FOUND = /not.?found|404|no such session|does not exist/i

/** One creation at a time per PR, so concurrent focus/send calls don't each make a session. */
const sessionLocks = new Map<string, Promise<unknown>>()

/** Create (or resume) the reviewer session for a PR and seed its context. */
export function ensureReviewSession(ctx: Plugin.Context, pr: PRRecord, model?: ReviewerModel): Promise<string> {
  const previous = sessionLocks.get(pr.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => ensureReviewSessionInner(ctx, pr, model))
  sessionLocks.set(pr.id, run)
  void run.finally(() => {
    if (sessionLocks.get(pr.id) === run) sessionLocks.delete(pr.id)
  }).catch(() => {})
  return run
}

async function ensureReviewSessionInner(ctx: Plugin.Context, pr: PRRecord, model?: ReviewerModel): Promise<string> {
  // Another OpenCode server may have created or switched the session since this record was read.
  const fresh = await getPR(pr.id).catch(() => undefined)
  if (fresh?.reviewSessionId) {
    pr.reviewSessionId = fresh.reviewSessionId
    pr.reviewModel = fresh.reviewModel
  }
  if (pr.reviewSessionId) {
    let gone = false
    try {
      await ctx.session.get({ sessionID: pr.reviewSessionId })
    } catch (err: any) {
      // Only a session that no longer exists is replaced; anything else is reported, never papered over.
      if (!NOT_FOUND.test(String(err?.message ?? err))) throw err
      gone = true
    }
    if (!gone) {
      if (model && !sameModel(model, pr.reviewModel)) {
        try {
          await ctx.session.switchModel({ sessionID: pr.reviewSessionId, model: modelInput(model) })
        } catch (err: any) {
          throw new Error(`Could not switch the reviewer to ${model.providerID}/${model.id}${model.variant ? ` (${model.variant})` : ""}: ${err?.message ?? err}`)
        }
        pr.reviewModel = modelInput(model)
        await savePR(pr)
      }
      return pr.reviewSessionId
    }
    pr.reviewSessionId = undefined
  }
  const details = await fetchDetails(pr).catch(() => undefined)
  const files = await fetchFiles(pr).catch(() => [])
  const digest = await authoringDigest(ctx, pr, files)

  const session = await ctx.session.create({
    title: `Review: ${pr.owner}/${pr.repo}#${pr.number}`,
    agent: REVIEWER_AGENT,
    model: model ? modelInput(model) : undefined,
    location: pr.directory ? { directory: pr.directory } : undefined,
    // Reviewer is read-only: it explains and judges, it does not modify the repo.
    permissions: [
      { action: "edit", resource: "**", effect: "deny" },
      { action: "bash", resource: "**", effect: "deny" },
      // V2's shell tool; read/grep/glob stay available for checking the repo.
      { action: "shell", resource: "**", effect: "deny" },
    ],
  })
  pr.reviewSessionId = session.id
  pr.reviewModel = model ? modelInput(model) : undefined
  await savePR(pr)

  const fileList = files
    .map((f) =>
      isPureRename(f)
        ? `- ${f.path} (moved from ${f.previousPath}, no content change)`
        : `- ${f.path} (+${f.additions}/-${f.deletions}, ${f.status}${f.previousPath && f.previousPath !== f.path ? ` from ${f.previousPath}` : ""})`,
    )
    .join("\n")
  await ctx.session.instructions.entry.put({
    sessionID: session.id,
    key: "pr-context",
    value: [
      `Pull request: ${pr.url}`,
      details ? `Title: ${details.title}` : "",
      details?.author ? `Author: ${details.author}` : "",
      details ? `Branch: ${details.headRef} -> ${details.baseRef} (${details.state})` : "",
      details?.body ? `Description:\n${details.body.slice(0, 4000)}` : "",
      `Changed files:\n${fileList || "(unknown)"}`,
    ]
      .filter(Boolean)
      .join("\n"),
  })
  await ctx.session.instructions.entry.put({
    sessionID: session.id,
    key: "authoring-history",
    value: digest,
  })
  return session.id
}

export interface FileReviewState {
  large: boolean
  diff?: string
  preambleEnd: number
  chunks: DiffChunk[]
  progress?: ChunkProgress
}

/** Diff + chunking + saved progress for one file. Progress resets if the chunk count changed. */
export async function fileReviewState(pr: PRRecord, filePath: string, files?: PRFile[]): Promise<FileReviewState> {
  const list = files ?? (await fetchFiles(pr))
  const file = list.find((f) => f.path === filePath)
  const chunksByFile = await fetchDiffByFile(pr).catch(() => ({}) as Record<string, string>)
  const diff = file ? fileDiff(file, chunksByFile) : undefined
  if (!file || !diff || !isLargeFile(file)) return { large: false, diff, preambleEnd: 0, chunks: [] }
  const { preambleEnd, chunks } = chunkDiff(diff)
  let progress = pr.progress?.[filePath]
  if (!progress || progress.total !== chunks.length || progress.current >= chunks.length) {
    progress = { current: 0, reviewed: [], total: chunks.length }
  }
  return { large: true, diff, preambleEnd, chunks, progress }
}

/**
 * Put the focused file (or, for a large file, its current chunk) into the
 * reviewer's context together with the matching per-file history.
 */
export async function focusFile(
  ctx: Plugin.Context,
  pr: PRRecord,
  filePath: string,
  model?: ReviewerModel,
  chunk?: { index: number; markReviewed?: number },
): Promise<ChunkProgress | undefined> {
  const sessionID = await ensureReviewSession(ctx, pr, model)
  const files = await fetchFiles(pr)
  const state = await fileReviewState(pr, filePath, files)
  const map = await buildFileMap(ctx, pr, files).catch(() => undefined)
  const links = map?.byFile[filePath] ?? []
  const remote = links.length === 0 ? await readRemoteContext(pr.id) : undefined
  const remoteHistory = remote ? renderRemoteFileHistory(filePath, remote) : undefined
  const brief = (await readPreReview(pr.id).catch(() => undefined))?.briefs[filePath]
  await ctx.session.instructions.entry.put({
    sessionID,
    key: "focused-prereview",
    value: brief ? renderBrief(brief) : "(no pre-review brief for this file yet)",
  })

  if (!state.large || !state.diff || state.chunks.length === 0) {
    const diff = state.diff
    const file = files.find((f) => f.path === filePath)
    const renamed = file?.previousPath && file.previousPath !== filePath ? ` (renamed from ${file.previousPath})` : ""
    await ctx.session.instructions.entry.put({
      sessionID,
      key: "focused-diff",
      value: isPureRename(file)
        ? `File in focus: ${filePath} — moved from ${file!.previousPath} with no content changes. Review only whether the move is correct (imports, routes, references to the old path), not the contents.`
        : diff
          ? `File in focus: ${filePath}${renamed}\n\n\`\`\`diff\n${diff.slice(0, 60_000)}\n\`\`\``
          : `File in focus: ${filePath}${renamed} (no diff available)`,
    })
    await ctx.session.instructions.entry.put({
      sessionID,
      key: "focused-file-history",
      value: remoteHistory ?? (map ? renderFileHistory(filePath, links) : `(per-file history unavailable for ${filePath})`),
    })
    return undefined
  }

  // Large file: review chunk by chunk.
  const progress = state.progress!
  if (chunk) {
    if (chunk.markReviewed !== undefined && !progress.reviewed.includes(chunk.markReviewed)) progress.reviewed.push(chunk.markReviewed)
    progress.current = Math.min(Math.max(0, chunk.index), state.chunks.length - 1)
  }
  progress.reviewed.sort((a, b) => a - b)
  pr.progress = { ...(pr.progress ?? {}), [filePath]: progress }
  await savePR(pr)

  const current = state.chunks[progress.current]
  const text = chunkText(state.diff, state.preambleEnd, current)
  const total = state.chunks.length
  const label = `chunk ${current.index + 1}/${total} (new lines ${current.newStart}–${current.newStart + Math.max(0, current.additions - 1)})`
  const map_ = state.chunks
    .map((c) => {
      const status = c.index === progress.current ? "REVIEWING" : progress.reviewed.includes(c.index) ? "reviewed" : "pending"
      return `  ${c.index + 1}. ${c.header.slice(0, 120)}  +${c.additions}/-${c.deletions}  [${status}]`
    })
    .join("\n")
  await ctx.session.instructions.entry.put({
    sessionID,
    key: "focused-diff",
    value: [
      `File in focus: ${filePath} — a large change, reviewed chunk by chunk. You are reviewing ${label}.`,
      `Review ONLY this chunk unless asked otherwise. Earlier chunks marked reviewed were already discussed; pending ones come later.`,
      `Chunks:\n${map_}`,
      `\n\`\`\`diff\n${text.slice(0, 60_000)}\n\`\`\``,
    ].join("\n"),
  })
  await ctx.session.instructions.entry.put({
    sessionID,
    key: "focused-file-history",
    value: remoteHistory ?? (map ? renderFileHistory(filePath, links, { label, lines: changedLines(text) }) : `(per-file history unavailable for ${filePath})`),
  })
  return progress
}

export async function sendChat(
  ctx: Plugin.Context,
  pr: PRRecord,
  text: string,
  onDone: () => void,
  model?: ReviewerModel,
  path?: string,
): Promise<void> {
  const sessionID = await ensureReviewSession(ctx, pr, model)
  // Tag the question with the file whose brief it was asked against; getChat strips the tag.
  await ctx.session.prompt({ sessionID, text: path ? `${FILE_TAG}${path}]\n${text}` : text })
  // Wait for the turn to finish in the background, then notify the GUI.
  void (async () => {
    try {
      await ctx.session.wait({ sessionID })
    } catch {
      /* interrupted */
    }
    onDone()
  })()
}

const FILE_TAG = "[about file: "
const FILE_TAG_RE = /^\[about file: ([^\]\n]+)\]\n/

export async function getChat(ctx: Plugin.Context, pr: PRRecord): Promise<{ messages: ChatMessage[]; pending: boolean }> {
  if (!pr.reviewSessionId) return { messages: [], pending: false }
  let messages: readonly any[]
  try {
    messages = await ctx.session.context({ sessionID: pr.reviewSessionId })
  } catch {
    return { messages: [], pending: false }
  }
  const out: ChatMessage[] = []
  let pending = false
  // Answers belong to the file of the question before them.
  let about: string | undefined
  for (const msg of messages) {
    if (msg?.type === "user") {
      if (typeof msg.text === "string" && msg.text.trim()) {
        const tag = msg.text.match(FILE_TAG_RE)
        about = tag?.[1]
        out.push({ id: msg.id, role: "user", text: tag ? msg.text.slice(tag[0].length) : msg.text, pending: false, path: about ?? null })
      }
    } else if (msg?.type === "assistant") {
      const texts: string[] = []
      for (const part of msg.content ?? []) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) texts.push(part.text)
      }
      const done = Boolean(msg.time?.completed)
      if (!done) pending = true
      const errorMessage = typeof msg.error?.message === "string" ? msg.error.message : undefined
      if (errorMessage) texts.push(`⚠️ Reviewer error: ${errorMessage}`)
      if (texts.length) out.push({ id: msg.id, role: "assistant", text: texts.join("\n\n"), pending: !done && !errorMessage, path: about ?? null })
      else if (!done) out.push({ id: msg.id, role: "assistant", text: "", pending: true, path: about ?? null })
    }
  }
  return { messages: out, pending }
}

/** Re-seed PR context and history (e.g. after new sessions were attached). */
export async function refreshContext(ctx: Plugin.Context, pr: PRRecord): Promise<void> {
  if (!pr.reviewSessionId) return
  const sessionID = pr.reviewSessionId
  await ctx.session.instructions.entry.put({
    sessionID,
    key: "authoring-history",
    value: await authoringDigest(ctx, pr),
  })
}

export { getPR }