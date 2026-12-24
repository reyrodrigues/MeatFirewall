import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Brief, ChatMessage, PRRecord } from "@meatfirewall/shared"
import { openStore, type OpenStoreOptions } from "../../src/store/index.ts"

const made: string[] = []
export function tempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mf-1a-"))
  made.push(dir)
  const home = path.join(dir, "home")
  process.env.MEATFIREWALL_HOME = home
  return home
}
export const cleanup = () => afterAll(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

export const clock = { now: () => 5_000 }
export const open = (home: string, extra: Partial<OpenStoreOptions> = {}) => openStore({ home, clock, ...extra })

export const pr = (id = "o-r-1", extra: Partial<PRRecord> = {}): PRRecord => ({
  id,
  url: "https://github.com/o/r/pull/1",
  owner: "o",
  repo: "r",
  number: 1,
  agent: "claude-code",
  sessions: [],
  createdAt: 1,
  updatedAt: 1,
  ...extra,
})
export const brief = (p: string, extra: Partial<Brief> = {}): Brief => ({
  v: 2,
  path: p,
  lowTouch: false,
  severity: 2,
  title: "t",
  what: "w",
  why: "y",
  intent: "matches",
  concerns: [],
  steps: [],
  sessions: [],
  diffHash: "abc",
  origin: "local",
  createdAt: 1,
  ...extra,
})
export const message = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  prId: "o-r-1",
  path: "a.ts",
  role: "assistant",
  text: "partial",
  status: "done",
  createdAt: 1,
  ...extra,
})
