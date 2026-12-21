import http from "node:http"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { extractPRUrl, isPRCreateCommand, resultText } from "./detect.ts"
import { recordSession, registerPR } from "./registry.ts"
import type { PRRecord } from "./types.ts"

const exec = promisify(execFile)

export interface IntakeResult {
  port: number
  listening: boolean
  close: () => void
}

export interface IntakeOptions {
  port: number
  onPR: (pr: PRRecord) => void
  log?: (msg: string) => void
}

/**
 * Local HTTP intake for agent hooks.
 *
 * - POST /hook/claude   Claude Code hook events (SessionStart, PostToolUse).
 * - POST /hook/generic  {url, agent, directory?, sessionId?, transcriptPath?} for other adapters.
 * - GET  /health        liveness probe.
 *
 * Binds loopback only. When another OpenCode server instance already owns the
 * port (CLI service + Desktop both load the plugin), listening is skipped and
 * the disk registry keeps both instances in sync.
 */
export function startIntake(opts: IntakeOptions): Promise<IntakeResult> {
  const log = opts.log ?? (() => {})
  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err) => {
      log(`intake error: ${err?.message ?? err}`)
      res.writeHead(500, { "Content-Type": "application/json" })
      res.end("{}")
    })
  })

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "/"
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true, name: "meatfirewall" }))
      return
    }
    if (req.method !== "POST") {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end("{}")
      return
    }
    const body = await readBody(req)
    let event: any
    try {
      event = JSON.parse(body)
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end("{}")
      return
    }

    if (url === "/hook/claude") {
      await handleClaude(event, log, opts.onPR)
    } else if (url === "/hook/generic") {
      if (typeof event?.url === "string") {
        const pr = await registerPR({
          url: event.url,
          agent: event.agent ?? "manual",
          directory: event.directory,
          session: event.sessionId
            ? { agent: event.agent ?? "manual", sessionId: event.sessionId, transcriptPath: event.transcriptPath, cwd: event.directory, recordedAt: Date.now() }
            : undefined,
        })
        if (pr) opts.onPR(pr)
      }
    }
    // Always an empty decision: never block the agent.
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end("{}")
  }

  return new Promise((resolve) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        log(`intake port ${opts.port} owned by another instance; using shared disk registry`)
        resolve({ port: opts.port, listening: false, close: () => {} })
      } else {
        log(`intake failed: ${err.message}`)
        resolve({ port: opts.port, listening: false, close: () => {} })
      }
    })
    server.listen(opts.port, "127.0.0.1", () => {
      log(`intake listening on 127.0.0.1:${opts.port}`)
      resolve({
        port: opts.port,
        listening: true,
        close: () => {
          server.close()
        },
      })
    })
  })
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > 32 * 1024 * 1024) {
        reject(new Error("body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

async function handleClaude(event: any, log: (m: string) => void, onPR: (pr: PRRecord) => void): Promise<void> {
  const name = event?.hook_event_name
  if (name === "SessionStart") {
    if (event.session_id) {
      await recordSession({
        agent: "claude-code",
        sessionId: event.session_id,
        transcriptPath: event.transcript_path,
        cwd: event.cwd,
        recordedAt: Date.now(),
      })
    }
    return
  }
  if (name !== "PostToolUse") return
  const command: string = event?.tool_input?.command ?? ""
  if (!isPRCreateCommand(command)) return

  let url = extractPRUrl(resultText(event.tool_response))
  if (!url && event.cwd) {
    // `gh pr create --web` prints no URL; resolve the branch's PR instead.
    try {
      const { stdout } = await exec("gh", ["pr", "view", "--json", "url", "--jq", ".url"], { cwd: event.cwd, timeout: 15_000 })
      url = extractPRUrl(stdout)
    } catch {
      /* no PR for this branch */
    }
  }
  if (!url) {
    log("gh pr create seen but no PR URL could be resolved")
    return
  }
  const pr = await registerPR({
    url,
    agent: "claude-code",
    directory: event.cwd,
    session: event.session_id
      ? {
          agent: "claude-code",
          sessionId: event.session_id,
          transcriptPath: event.transcript_path,
          cwd: event.cwd,
          recordedAt: Date.now(),
        }
      : undefined,
  })
  if (pr) {
    log(`registered ${pr.id} from Claude Code session ${event.session_id ?? "?"}`)
    onPR(pr)
  }
}