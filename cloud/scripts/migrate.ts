/** DATABASE_URL=<direct owner connection string> bun cloud/scripts/migrate.ts */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { migrate } from "../src/migrate.ts"

const url = process.env.DATABASE_URL
if (!url) throw new Error("Set DATABASE_URL to the database owner's direct (not pooled) connection string")

const dir = fileURLToPath(new URL("../migrations", import.meta.url))
const migrations = readdirSync(dir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }))

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  const applied = await migrate({ exec: (sql) => client.query(sql), query: (sql, params) => client.query(sql, params) }, migrations)
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Already up to date")
} finally {
  await client.end()
}
