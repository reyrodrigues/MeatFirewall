import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { cleanup, open, pr, tempHome } from "./helpers.ts"
import { MIGRATIONS } from "../../src/store/index.ts"

cleanup()

const child = (...args: string[]) =>
  Bun.spawn([process.execPath, path.join(import.meta.dir, "child.ts"), ...args], { stdout: "pipe", stderr: "inherit" })
async function ready(p: ReturnType<typeof child>) {
  const reader = p.stdout.getReader()
  const { value } = await reader.read()
  reader.releaseLock()
  expect(new TextDecoder().decode(value)).toContain("ready")
}

test("two processes opening a new database and writing at once lose nothing", async () => {
  const home = tempHome()
  const n = 300
  const procs = [child("write", home, String(n)), child("write", home, String(n))]
  mkdirSync(path.dirname(home), { recursive: true })
  writeFileSync(path.join(path.dirname(home), "go"), "")
  await Promise.all(procs.map(ready))
  writeFileSync(path.join(path.dirname(home), "start"), "")
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0])
  const store = open(home)
  expect(store.getPR("o-r-1")?.discoveredAt).toBe(2 * n)
  expect(store.listFileStates("o-r-1")[0]?.progress?.current).toBe(2 * n)
  store.close()
}, 30_000)

test("a crash in the middle of a migration leaves the old database intact", async () => {
  const home = tempHome()
  const store = open(home)
  store.putPR(pr())
  store.close()
  const p = child("crash", home)
  await p.exited
  expect(p.signalCode).toBe("SIGKILL")
  const db = new Database(path.join(home, "app.db"))
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.at(-1)!.version })
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'half'").all()).toEqual([])
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
  db.close()
  const again = open(home)
  expect(again.getPR("o-r-1")).toBeDefined()
  again.close()
})

test("another process's answer is left streaming until that process dies", async () => {
  const home = tempHome()
  const p = child("stream", home)
  await ready(p)
  const during = open(home)
  expect(during.listMessages("o-r-1")[0]?.status).toBe("streaming")
  during.close()
  p.kill("SIGKILL")
  await p.exited
  const after = open(home)
  expect(after.listMessages("o-r-1")[0]?.status).toBe("stopped")
  after.close()
})
