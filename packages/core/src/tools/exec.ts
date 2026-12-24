/** One child process: no shell, its own process group, a timeout, a size cap and abort. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { AppError } from "@meatfirewall/shared"

export interface ExecOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  input?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** Cap on stdout and stderr together. */
  maxBytes?: number
  /** Used in error messages. Arguments are never put in them. */
  label?: string
}
export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
/** How long to keep reading after the process exited while something else holds its pipes open. */
const DRAIN_MS = 500

const live = new Set<number>()
let exitHooked = false

const windows = process.platform === "win32"

function killGroup(pid: number | undefined): void {
  if (!pid) return
  // Windows has no process groups; this ends the process and what it started.
  if (windows) return void spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true })
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    /* already gone */
  }
}

/** Resolves for any exit code. Rejects with AppError for timeout, abort, oversize output and spawn failures. */
export function exec(file: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const label = opts.label ?? file
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  if (opts.signal?.aborted) return Promise.reject(new AppError("aborted", "Stopped"))

  return new Promise((resolve, reject) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let code: number | null = null
    let failure: AppError | undefined
    let done = false
    let drain: ReturnType<typeof setTimeout> | undefined
    let child: ChildProcess
    const spawnFailed = (e: unknown) => {
      const errno = (e as NodeJS.ErrnoException).code
      return errno === "ENOENT" || errno === "EACCES"
        ? new AppError("tool_missing", `${label} could not be started`, { reason: errno })
        : new AppError("internal", `${label} could not be started: ${errno ?? "unknown error"}`)
    }
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        // On Windows this would open a console window instead.
        detached: !windows,
        windowsHide: true,
        shell: false,
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      })
    } catch (e) {
      reject(spawnFailed(e))
      return
    }
    if (child.pid) live.add(child.pid)
    if (!exitHooked) {
      exitHooked = true
      process.on("exit", () => live.forEach(killGroup))
    }

    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (drain) clearTimeout(drain)
      opts.signal?.removeEventListener("abort", onAbort)
      // Anything the child left running in its group goes with it. On Windows a finished one leaves no group to end.
      if (!windows) killGroup(child.pid)
      if (child.pid) live.delete(child.pid)
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (failure) reject(failure)
      else resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), code })
    }
    const scheduleDrain = () => {
      if (drain) clearTimeout(drain)
      drain = setTimeout(finish, DRAIN_MS)
    }
    const fail = (e: AppError) => {
      if (done || failure) return
      failure = e
      killGroup(child.pid)
      scheduleDrain()
    }
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        fail(
          new AppError("internal", `Output of ${label} was larger than ${Math.round((maxBytes / 1024 / 1024) * 10) / 10} MB`, {
            reason: "output_too_large",
            maxBytes,
          }),
        )
        return
      }
      into.push(chunk)
      if (drain && !failure) scheduleDrain()
    }
    // Keep the partial output on a timeout: a login shell may have printed what we need.
    const timer = setTimeout(
      () =>
        fail(
          new AppError("timeout", `${label} did not finish within ${Math.round((timeoutMs / 1000) * 10) / 10} s`, {
            get stdout() {
              return Buffer.concat(out).toString("utf8")
            },
          }),
        ),
      timeoutMs,
    )
    const onAbort = () => fail(new AppError("aborted", "Stopped"))
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout?.on("data", collect(out))
    child.stderr?.on("data", collect(err))
    child.stdout?.on("error", () => {})
    child.stderr?.on("error", () => {})
    child.on("error", (e) => {
      failure ??= spawnFailed(e)
      finish()
    })
    child.on("exit", (c) => {
      code = c
      scheduleDrain()
    })
    child.on("close", (c) => {
      code ??= c
      finish()
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        /* the child may exit without reading */
      })
      child.stdin.end(opts.input)
    }
  })
}
