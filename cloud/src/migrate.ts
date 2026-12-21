/** Applies numbered migrations in order, each in its own transaction, exactly once. */
export interface MigrationClient {
  /** Runs one or more statements without parameters. */
  exec(sql: string): Promise<unknown>
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}
export interface Migration { name: string; sql: string }

export async function migrate(client: MigrationClient, migrations: Migration[]): Promise<string[]> {
  const bad = migrations.find((m) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(m.name))
  if (bad) throw new Error(`Migration names look like 0001_name.sql, not ${bad.name}`)
  await client.exec("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())")
  const applied: string[] = []
  for (const m of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
    await client.exec("begin")
    try {
      // Held until commit, so two runners cannot apply the same file.
      await client.query("select pg_advisory_xact_lock(727274)")
      const done = await client.query("select 1 from schema_migrations where name = $1", [m.name])
      if (done.rows.length === 0) {
        await client.exec(m.sql)
        await client.query("insert into schema_migrations (name) values ($1)", [m.name])
        applied.push(m.name)
      }
      await client.exec("commit")
    } catch (err) {
      await client.exec("rollback")
      throw err
    }
  }
  return applied
}
