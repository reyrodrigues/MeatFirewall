import { Plugin } from "@opencode/plugin"
import { MeatFirewall } from "./rpc.ts"
import { extractPRUrl, isPRCreateCommand, parsePRUrl, prId, resultText } from "./detect.ts"
import { createIssueComment, fetchDetails, fetchDiffByFile, fetchFiles, listIssueComments, resolveComment, submitReview, updateIssueComment, viewerLogin } from "./github.ts"
import { buildContext, findContextComment, importRemoteContext, readRemoteContext, renderContextComment } from "./context.ts"
import { isLargeFile } from "./chunks.ts"
import { discoverSessions } from "./discover.ts"
import { buildFileMap, loadAllTranscripts } from "./filemap.ts"
import { startIntake } from "./intake.ts"
import { sessionKeyOf } from "./touches.ts"
import { getPR, listPRs, recordSession, registerPR, registryHome, removePR, savePR, watchPRs } from "./registry.ts"
import {
  ensureReviewSession,
  fileReviewState,
  focusFile,
  getChat,
  refreshContext,
  registerReviewerAgent,
  sendChat,
  type ReviewerModel,
} from "./reviewer.ts"
import { buildDigest } from "./transcripts.ts"
import { isPreReviewRunning, modelKey, readPreReview, reviewOrder, startPreReview, type PreReview } from "./prereview.ts"
import type { PRRecord, PRSummary } from "./types.ts"

const DEFAULT_INTAKE_PORT = 47823

interface Options {
  intakePort?: number
  model?: ReviewerModel
}

function summarize(pr: PRRecord, title?: string): PRSummary {
  return {
    id: pr.id,
    url: pr.url,
    owner: pr.owner,
    repo: pr.repo,
    number: pr.number,
    title: title ?? null,
    agent: pr.agent,
    sessionCount: pr.sessions.length,
    createdAt: pr.createdAt,
  }
}

/** Serializes read-modify-write updates of one PR record within this server. */
const prLocks = new Map<string, Promise<unknown>>()
function withPRLock<T>(prId: string, fn: () => Promise<T>): Promise<T> {
  const run = (prLocks.get(prId) ?? Promise.resolve()).catch(() => {}).then(fn)
  prLocks.set(prId, run)
  void run.finally(() => {
    if (prLocks.get(prId) === run) prLocks.delete(prId)
  }).catch(() => {})
  return run
}

export default Plugin.define({
  id: "meatfirewall",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options
    const log = (msg: string) => console.log(`[meatfirewall] ${msg}`)

    await registerReviewerAgent(ctx)

    const notify = { prs: () => {}, chat: (_prId: string) => {}, prereview: (_r: PreReview) => {} }

    /** Brief every file in the background; the GUI follows along through prereviewUpdated. */
    const kickPreReview = (pr: PRRecord, opts: { force?: boolean; model?: ReviewerModel } = {}) => {
      if (isPreReviewRunning(pr.id)) return false
      const model = opts.model ?? pr.reviewModel ?? options.model
      void startPreReview(ctx, pr, { ...opts, model, onProgress: (r) => notify.prereview(r) })
        .then((r) => log(`pre-review ${pr.id}: ${r.status} ${r.done}/${r.total} (${modelKey(model)})`))
        .catch((err) => log(`pre-review ${pr.id} failed: ${err?.message ?? err}`))
      return true
    }
    const emitPRsChanged = () => notify.prs()
    const emitChatUpdated = (prId: string) => notify.chat(prId)

    const intakePort = options.intakePort ?? DEFAULT_INTAKE_PORT
    const intake = await startIntake({ port: intakePort, onPR: () => emitPRsChanged(), log })

    const rpc = await ctx.rpc.register(MeatFirewall, {
      async listPRs() {
        const prs = await listPRs()
        const summaries: PRSummary[] = []
        for (const pr of prs) {
          const details = await fetchDetails(pr).catch(() => undefined)
          summaries.push(summarize(pr, details?.title))
        }
        return { prs: summaries }
      },

      async getPR(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const [details, files] = await Promise.all([
          fetchDetails(pr).catch(() => undefined),
          fetchFiles(pr).catch(() => []),
        ])
        // PRs never scanned (added manually, or captured before discovery existed): find their sessions now.
        if (!pr.discoveredAt) {
          const found = await discoverSessions(ctx, pr, files).catch(() => undefined)
          if (found?.added) await refreshContext(ctx, pr).catch(() => {})
        }
        const map = await buildFileMap(ctx, pr, files).catch(() => undefined)
        const login = await viewerLogin()
        const remote = await readRemoteContext(pr.id)
        return {
          pr: {
            id: pr.id,
            url: pr.url,
            owner: pr.owner,
            repo: pr.repo,
            number: pr.number,
            agent: pr.agent,
            directory: pr.directory ?? null,
            branch: pr.branch ?? null,
            reviewSessionId: pr.reviewSessionId ?? null,
            verdicts: pr.verdicts ?? {},
            submittedReview: pr.submittedReview ?? null,
            viewer: login ? { login, isAuthor: Boolean(details?.author) && details!.author.toLowerCase() === login.toLowerCase() } : null,
            remoteContext: remote
              ? { url: remote.url, author: remote.author, updatedAt: remote.updatedAt, files: Object.keys(remote.context.files).length, sessions: remote.context.sessions.length }
              : null,
            contextComment: pr.contextComment ?? null,
            createdAt: pr.createdAt,
            sessions: pr.sessions.map((s) => ({
              agent: s.agent,
              sessionId: s.sessionId,
              cwd: s.cwd ?? null,
              recordedAt: s.recordedAt,
              transcriptPath: s.transcriptPath ?? null,
              touchedFiles: map?.sessionHits[sessionKeyOf(s)] ?? 0,
              discovered: Boolean(s.discovered),
              evidence: s.evidence ?? [],
            })),
          },
          details: details ?? null,
          files: files.map((f) => ({
            path: f.path,
            previousPath: f.previousPath ?? null,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            hasPatch: Boolean(f.patch),
            sessionCount: map?.byFile[f.path]?.length ?? 0,
            large: isLargeFile(f),
            reviewedChunks: pr.progress?.[f.path]?.reviewed.length ?? 0,
            totalChunks: pr.progress?.[f.path]?.total ?? 0,
          })),
          error: details ? null : "Could not fetch PR details from GitHub (is gh authenticated?)",
        }
      },

      async getFileDiff(input, context) {
        const { prId, path } = input as { prId: string; path: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const state = await fileReviewState(pr, path).catch(() => undefined)
        if (!state?.diff) return { available: false, diff: null, large: false, chunks: [], progress: null }
        return { diff: state.diff, available: true, large: state.large, chunks: state.chunks, progress: state.progress ?? null }
      },

      async getFileSessions(input, context) {
        const { prId, path } = input as { prId: string; path: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const map = await buildFileMap(ctx, pr)
        const links = map.byFile[path] ?? []
        return {
          path,
          sessions: links.map((l) => ({
            agent: l.agent,
            sessionId: l.sessionId,
            transcriptPath: l.transcriptPath ?? null,
            edits: l.edits,
            shellMentions: l.shellMentions,
            firstAt: l.firstAt ?? null,
            lastAt: l.lastAt ?? null,
            touches: l.touches.map((t) => ({
              path: t.path,
              op: t.op,
              tool: t.tool,
              timestamp: t.timestamp ?? null,
              subagent: t.subagent ?? null,
              prompt: t.prompt ?? null,
              rationale: t.rationale ?? null,
              change: t.change ?? null,
              command: t.command ?? null,
            })),
          })),
        }
      },

      async focusFile(input, context) {
        const { prId, path } = input as { prId: string; path: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        await focusFile(ctx, pr, path, pr.reviewModel ? undefined : options.model)
        return { ok: true }
      },

      async focusChunk(input, context) {
        const { prId, path, index, markReviewed } = input as { prId: string; path: string; index: number; markReviewed?: number }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const progress = await focusFile(ctx, pr, path, pr.reviewModel ? undefined : options.model, { index, markReviewed })
        return { progress: progress ?? null }
      },

      async getChat(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        return { ...(await getChat(ctx, pr)), model: pr.reviewModel ?? null }
      },

      async sendChat(input, context) {
        const { prId, text, model, path } = input as { prId: string; text: string; model?: ReviewerModel; path?: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        await sendChat(ctx, pr, text, () => emitChatUpdated(prId), model ?? (pr.reviewModel ? undefined : options.model), path)
        return { ok: true }
      },

      async setVerdict(input, context) {
        const { prId, path, verdict, note } = input as { prId: string; path: string; verdict: "approved" | "changes" | "none"; note?: string }
        // Quick approvals arrive together: read-modify-write one at a time, or the last write drops the others.
        const result = await withPRLock(prId, async () => {
          const pr = await getPR(prId)
          if (!pr) return undefined
          const verdicts = { ...(pr.verdicts ?? {}) }
          if (verdict === "none") delete verdicts[path]
          // No undefined values: the RPC output must be plain JSON.
          else verdicts[path] = note?.trim() ? { verdict, note: note.trim(), at: Date.now() } : { verdict, at: Date.now() }
          pr.verdicts = verdicts
          await savePR(pr)
          return verdicts
        })
        if (!result) return context.error("not_found", `No PR ${prId}`, { prId })
        return { verdicts: result }
      },

      async submitReview(input, context) {
        const { prId, event, body } = input as { prId: string; event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        try {
          await submitReview(pr, event, body)
        } catch (err: any) {
          const message = String(err?.message ?? err).slice(0, 500)
          return context.error("github", message, { message })
        }
        pr.submittedReview = { event, at: Date.now() }
        await savePR(pr)
        return { ok: true }
      },

      async publishContext(input, context) {
        const { prId, note } = input as { prId: string; note?: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        try {
          const login = await viewerLogin()
          const chat = (await getChat(ctx, pr).catch(() => ({ messages: [] }))).messages
          const body = renderContextComment(await buildContext(ctx, pr, { by: login, chat, note }))
          // One context comment per author: re-approving updates it.
          const existing = findContextComment(await listIssueComments(pr), login)
          const comment = existing ? await updateIssueComment(pr, existing.id, body) : await createIssueComment(pr, body)
          let resolved = true
          await resolveComment(comment.nodeId).catch((err) => {
            resolved = false
            log(`could not resolve context comment on ${prId}: ${err?.message ?? err}`)
          })
          await withPRLock(prId, async () => {
            const fresh = (await getPR(prId)) ?? pr
            fresh.contextComment = { id: comment.id, url: comment.url, at: Date.now(), resolved }
            await savePR(fresh)
          })
          return { url: comment.url, resolved, updated: Boolean(existing), chars: body.length }
        } catch (err: any) {
          const message = String(err?.stderr ?? err?.message ?? err).slice(0, 500)
          return context.error("github", message, { message })
        }
      },

      async stopChat(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        if (pr.reviewSessionId) await ctx.session.interrupt({ sessionID: pr.reviewSessionId }).catch(() => {})
        emitChatUpdated(prId)
        return { ok: true }
      },

      async listModels() {
        const [list, def] = await Promise.all([
          ctx.model.list({ types: ["chat"] }).catch(() => undefined),
          ctx.model.default().catch(() => undefined),
        ])
        const models = (list?.data ?? [])
          .filter((m) => m.enabled !== false && m.status !== "deprecated")
          .map((m) => ({
            providerID: String(m.providerID),
            id: m.id,
            name: m.name,
            variants: (m.variants ?? []).map((v) => v.id),
            defaultVariant: m.experimental?.defaultVariant ?? null,
            released: m.time?.released ?? 0,
          }))
        const d = def?.data
        return {
          models,
          default: d ? { providerID: String(d.providerID), id: d.id, ...(options.model?.variant ? { variant: options.model.variant } : {}) } : null,
        }
      },

      async addPR(input, context) {
        const { url } = input as { url: string }
        const parsed = parsePRUrl(url.trim())
        if (!parsed) return context.error("invalid_url", "Not a GitHub PR URL", { url })
        const pr = await registerPR({ url: url.trim(), agent: "manual", associate: false })
        if (!pr) return context.error("invalid_url", "Not a GitHub PR URL", { url })
        emitPRsChanged()
        // Find its authoring sessions from history in the background.
        void discoverSessions(ctx, pr)
          .then((found) => {
            if (found.added) log(`discovered ${found.added} session(s) for ${pr.id}`)
            emitPRsChanged()
          })
          .catch(() => {})
        return { prId: pr.id }
      },

      async removePR(input) {
        const { prId } = input as { prId: string }
        await removePR(prId)
        emitPRsChanged()
        return { ok: true }
      },

      async refreshPR(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        await Promise.all([fetchDetails(pr, true).catch(() => {}), fetchFiles(pr, true).catch(() => {}), fetchDiffByFile(pr, true).catch(() => {})])
        await discoverSessions(ctx, pr).catch(() => {})
        await refreshContext(ctx, pr).catch(() => {})
        emitPRsChanged()
        return { ok: true }
      },

      async getPreReview(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const [review, files] = await Promise.all([readPreReview(prId), fetchFiles(pr).catch(() => [])])
        const briefs = review?.briefs ?? {}
        return {
          status: review?.status ?? "idle",
          running: isPreReviewRunning(prId) || review?.status === "running",
          done: review?.done ?? 0,
          total: review?.total ?? files.length,
          model: review?.model ?? null,
          error: review?.error ?? null,
          order: reviewOrder(files, briefs),
          briefs: Object.values(briefs),
        }
      },

      async startPreReview(input, context) {
        const { prId, force, model } = input as { prId: string; force?: boolean; model?: ReviewerModel }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        // A third-party reviewer first downloads the author's published context, then reviews with it.
        const [login, details] = await Promise.all([viewerLogin(), fetchDetails(pr).catch(() => undefined)])
        const self = Boolean(login && details?.author && details.author.toLowerCase() === login.toLowerCase())
        let imported: { url: string; author: string; updatedAt: string; files: number; sessions: number } | null = null
        if (!self) {
          const remote = await importRemoteContext(pr).catch((err) => {
            log(`context import for ${prId} failed: ${err?.message ?? err}`)
            return undefined
          })
          if (remote) {
            log(`imported MeatFirewall context for ${prId} from @${remote.author}`)
            imported = { url: remote.url, author: remote.author, updatedAt: remote.updatedAt, files: Object.keys(remote.context.files).length, sessions: remote.context.sessions.length }
            await refreshContext(ctx, pr).catch(() => {})
            emitPRsChanged()
          }
        }
        return { started: kickPreReview(pr, { force, model }), remoteContext: imported }
      },

      async getHistory(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const transcripts = await loadAllTranscripts(ctx, pr)
        return { digest: buildDigest(transcripts) }
      },

      async discoverSessions(input, context) {
        const { prId } = input as { prId: string }
        const pr = await getPR(prId)
        if (!pr) return context.error("not_found", `No PR ${prId}`, { prId })
        const found = await discoverSessions(ctx, pr)
        if (found.added) {
          await refreshContext(ctx, pr).catch(() => {})
          emitPRsChanged()
        }
        return { added: found.added, candidates: found.candidates, directory: found.directory ?? null }
      },

      async status() {
        const prs = await listPRs()
        return { home: registryHome(), intakePort, listening: intake.listening, prCount: prs.length }
      },
    })

    notify.prs = () => {
      void rpc.events.emit("prsChanged", {}).catch(() => {})
    }
    notify.chat = (prId: string) => {
      void rpc.events.emit("chatUpdated", { prId }).catch(() => {})
    }
    notify.prereview = (r: PreReview) => {
      void rpc.events.emit("prereviewUpdated", { prId: r.prId, done: r.done, total: r.total, status: r.status }).catch(() => {})
    }

    // OpenCode's own agent opening a PR: watch bash tool results in-process.
    const toolHook = await ctx.tool.hook("execute.after", async (event) => {
      if (event.status !== "completed") return
      if (event.tool !== "bash" && event.tool !== "shell") return
      const input = event.input as { command?: string } | undefined
      const command = input?.command ?? ""
      if (!isPRCreateCommand(command)) return
      const url = extractPRUrl(resultText(event.result?.content ?? event.result?.output))
      if (!url) return
      const directory = ctx.location.directory
      const now = Date.now()
      await recordSession({ agent: "opencode", sessionId: event.sessionID, cwd: directory, recordedAt: now })
      const pr = await registerPR({
        url,
        agent: "opencode",
        directory,
        session: { agent: "opencode", sessionId: event.sessionID, cwd: directory, recordedAt: now },
      })
      // Attach other recent OpenCode sessions from the same project.
      if (pr) {
        try {
          const page = await ctx.session.list({ directory, limit: 30 })
          const cutoff = now - 14 * 24 * 3600 * 1000
          let changed = false
          for (const session of page.data ?? []) {
            if (session.id === pr.reviewSessionId) continue
            if ((session.time?.updated ?? 0) < cutoff) continue
            if (pr.sessions.some((s) => s.agent === "opencode" && s.sessionId === session.id)) continue
            pr.sessions.push({ agent: "opencode", sessionId: session.id, cwd: directory, recordedAt: session.time?.updated ?? now })
            changed = true
          }
          if (changed) await savePR(pr)
        } catch {
          /* listing unavailable */
        }
        log(`registered ${pr.id} from OpenCode session ${event.sessionID}`)
        emitPRsChanged()
      }
    })

    // The pre-review runs only when a PR is opened in the GUI (startPreReview), with the model picked there.
    const watcher = watchPRs(() => emitPRsChanged())

    log(`ready (registry ${registryHome()}, intake ${intake.listening ? `:${intakePort}` : "shared"})`)

    return async () => {
      intake.close()
      watcher?.close()
      await toolHook.dispose()
      await rpc.dispose()
    }
  },
})