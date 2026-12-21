/** Run by processes.test.ts in a separate process. */
import { existsSync } from "node:fs"
import path from "node:path"
import { MIGRATIONS, openStore } from "../../src/store/index.ts"
import { message, pr } from "./helpers.ts"

const [task, home, arg] = process.argv.slice(2) as [string, string, string]
const clock = { now: () => Date.now() }

if (task === "write") {
  while (!existsSync(path.join(path.dirname(home), "go"))) Bun.sleepSync(2)
  const store = openStore({ home, clock })
  if (!store.getPR("o-r-1")) store.putPR(pr("o-r-1", { discoveredAt: 0 }))
  process.stdout.write("ready\n")
  while (!existsSync(path.join(path.dirname(home), "start"))) Bun.sleepSync(2)
  for (let i = 0; i < Number(arg); i++) {
    store.updatePR("o-r-1", (p) => ({ ...p, discoveredAt: p.discoveredAt! + 1 }))
    store.updateFileState("o-r-1", "a.ts", (s) => ({ ...s, progress: { current: (s.progress?.current ?? 0) + 1, reviewed: [], total: 0 } }))
  }
  store.close()
} else if (task === "crash") {
  // Die with half of a migration applied and nothing committed.
  openStore({
    home,
    clock,
    migrations: [
      ...MIGRATIONS,
      {
        version: MIGRATIONS.at(-1)!.version + 1,
        up: (db) => {
          db.exec("CREATE TABLE half (x); DELETE FROM prs;")
          process.kill(process.pid, "SIGKILL")
        },
      },
    ],
  })
} else if (task === "stream") {
  const store = openStore({ home, clock })
  store.putPR(pr())
  store.putMessage(message("m", { status: "streaming" }))
  process.stdout.write("ready\n")
  setInterval(() => {}, 1000)
}
