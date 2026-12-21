// Spike S1: what the real core needs from the runtime, to run under the hardened runtime.
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { tmpdir } from "node:os"

const db = new Database(join(tmpdir(), `mf-s1-${process.pid}.db`), { create: true })
db.run("pragma journal_mode = wal")
db.run("create table t (n integer)")
for (let i = 0; i < 1000; i++) db.run("insert into t values (?)", [i])
const sqlite = (db.query("select sum(n) as s from t").get() as { s: number }).s === 499500
db.close()
for (const suffix of ["", "-wal", "-shm"]) await Bun.file(db.filename + suffix).delete().catch(() => {})

let x = 0
const started = performance.now()
for (let i = 0; i < 100_000_000; i++) x = (x + i) | 0
const loopMs = Math.round(performance.now() - started)

const git = Bun.spawnSync(["/usr/bin/git", "--version"]).exitCode === 0
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
const http = (await (await fetch(server.url)).text()) === "ok"
server.stop(true)
const zstd = Bun.zstdDecompressSync(Bun.zstdCompressSync(Buffer.from("abc"))).toString() === "abc"

console.log(JSON.stringify({ sqlite, loopMs, git, http, zstd }))
