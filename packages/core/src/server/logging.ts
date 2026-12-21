import { format } from "node:util"
import type { Logger } from "../ports.ts"

/** Logs go to stderr; Rust writes them to the log file. */
export function createStderrLogger(write: (line: string) => void = (l) => void process.stderr.write(l)): Logger {
  const log = (level: string) => (msg: string, data?: Record<string, unknown>) =>
    write(`${new Date().toISOString()} ${level} ${msg}${data ? ` ${JSON.stringify(data)}` : ""}\n`)
  return { info: log("info"), warn: log("warn"), error: log("error") }
}

const CONSOLE_METHODS = ["log", "info", "debug", "warn", "error", "trace", "dir", "table"] as const

export interface ProtocolOutput {
  write(chunk: string): boolean
  once(event: string, listener: (...args: unknown[]) => void): unknown
  off(event: string, listener: (...args: unknown[]) => void): unknown
}

/**
 * Reserve stdout for the protocol. Returns the only handle that still writes to it; console output
 * and stray `process.stdout.write` calls from then on go to stderr. Call before anything else logs.
 */
export function claimStdout(): ProtocolOutput {
  const stdout = process.stdout
  const write = stdout.write.bind(stdout)
  const toStderr = (...args: unknown[]) => void process.stderr.write(`${format(...args)}\n`)
  for (const name of CONSOLE_METHODS) console[name] = toStderr
  stdout.write = process.stderr.write.bind(process.stderr) as typeof stdout.write
  return {
    write: (chunk) => write(chunk),
    once: (event, listener) => stdout.once(event, listener),
    off: (event, listener) => stdout.off(event, listener),
  }
}
