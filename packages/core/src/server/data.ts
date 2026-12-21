/** data.*: what the data folder holds (Settings, Data & Privacy), and clearing what can be had again. */
import { lstatSync, readdirSync } from "node:fs"
import path from "node:path"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"

/** Where the plugin kept its files, in the same folder. */
const LEGACY = ["prs", "sessions", "touches", "cache"]

/** Bytes in a file or folder. Links are not followed, and what cannot be read counts as nothing. */
function sizeOf(file: string): number {
  try {
    const s = lstatSync(file)
    if (s.isFile()) return s.size
    return s.isDirectory() ? readdirSync(file).reduce((n, name) => n + sizeOf(path.join(file, name)), 0) : 0
  } catch {
    return 0
  }
}

export function createDataHandlers(deps: ServerDeps): Pick<Handlers, "data.usage" | "data.clearCaches"> {
  const { store, home, events } = deps
  const sum = (names: string[]) => names.reduce((n, name) => n + sizeOf(path.join(home, name)), 0)
  return {
    "data.usage": () => ({
      home,
      databaseBytes: sum(["app.db", "app.db-wal", "app.db-shm"]),
      cacheBytes: store.cacheBytes(),
      logsBytes: sum(["logs"]),
      legacyBytes: sum(LEGACY),
      lastImport: store.lastImport() ?? null,
    }),
    "data.clearCaches": () => {
      const freedBytes = store.cacheBytes()
      store.clearCaches()
      events.emit("models.changed", {})
      events.emit("prs.changed", {})
      return { freedBytes }
    },
  }
}
