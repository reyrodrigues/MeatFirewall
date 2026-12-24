/**
 * Schema migrations, embedded because the core is compiled to one binary.
 * Never edit a released migration: add the next version.
 */
import type { Database } from "bun:sqlite"

export interface Migration {
  version: number
  up(db: Database): void
}

const V1 = `
CREATE TABLE prs (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE pr_sessions (
  pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
  agent TEXT NOT NULL, session_id TEXT NOT NULL, data TEXT NOT NULL, position INTEGER NOT NULL,
  PRIMARY KEY (pr_id, agent, session_id)
);
CREATE TABLE session_index (
  agent TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT, recorded_at INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (agent, session_id)
);
CREATE INDEX session_index_recorded ON session_index (recorded_at);
-- No foreign key: a cache may be filled before its PR row exists. deletePR removes it explicitly.
CREATE TABLE gh_cache (pr_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (pr_id, kind));
CREATE TABLE touch_cache (agent TEXT NOT NULL, session_id TEXT NOT NULL, sig TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (agent, session_id));
CREATE TABLE file_state (
  pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, reviewed INTEGER NOT NULL, verdict TEXT, progress TEXT,
  PRIMARY KEY (pr_id, path)
);
CREATE TABLE briefs (
  pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, chunk_key TEXT NOT NULL, data TEXT NOT NULL, diff_hash TEXT NOT NULL, model TEXT, origin TEXT NOT NULL,
  PRIMARY KEY (pr_id, path, chunk_key)
);
CREATE TABLE remote_contexts (
  pr_id TEXT PRIMARY KEY REFERENCES prs(id) ON DELETE CASCADE,
  url TEXT NOT NULL, author TEXT NOT NULL, updated_at TEXT NOT NULL, context TEXT NOT NULL
);
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL,
  -- Process that is answering, while the status is queued or streaming.
  writer_pid INTEGER
);
CREATE INDEX chat_messages_pr ON chat_messages (pr_id, path, created_at);
CREATE TABLE connections (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE models (connection_id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- What the legacy import has already brought over, so a repeat never undoes a later change.
CREATE TABLE legacy_imports (key TEXT PRIMARY KEY);
`

const V2 = `
ALTER TABLE file_state ADD COLUMN reviewed_hash TEXT;
`

const V3 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

// The log of what was published moves out from among GitHub's caches, where removing a PR deleted it.
const V4 = `
CREATE TABLE publish_log (pr_url TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (pr_url, key));
INSERT OR IGNORE INTO publish_log (pr_url, key, value)
  SELECT lower(json_extract(p.data, '$.url')), e.key, e.value
  FROM gh_cache c JOIN prs p ON p.id = c.pr_id, json_each(CASE WHEN json_valid(c.data) THEN c.data ELSE '{}' END) e
  WHERE c.kind = 'publish:reviews' AND e.type = 'text';
DELETE FROM gh_cache WHERE kind = 'publish:reviews';
`

const V5 = `
CREATE TABLE line_comments (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, data TEXT NOT NULL
);
CREATE INDEX line_comments_pr ON line_comments (pr_id, created_at);
`

const V6 = `
CREATE TABLE peer_comments (repo TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
`

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, up: (db) => void db.exec(V1) },
  { version: 2, up: (db) => void db.exec(V2) },
  { version: 3, up: (db) => void db.exec(V3) },
  { version: 4, up: (db) => void db.exec(V4) },
  { version: 5, up: (db) => void db.exec(V5) },
  { version: 6, up: (db) => void db.exec(V6) },
]
