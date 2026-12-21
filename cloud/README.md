# MeatFirewall Cloud

Optional sync and context links: a Hono app on a Cloudflare Worker, Neon Postgres behind
Hyperdrive, Neon Auth for sign-in. Nothing here has been deployed.

```bash
bun run --cwd cloud typecheck
bun run --cwd cloud test          # PGlite running the real migrations; no network
```

## Setup by hand

Try changes on a Neon
branch first. Each branch has its own Auth URL, OAuth clients and settings.

**Decide first** (plan §11): a Cloudflare Worker in front of Neon; that the service can technically
read synced data; the domain.

**Neon**

1. Create a project on AWS, without IP Allow or Private Networking (Neon Auth needs both off).
   Note its region (for step 12). Under Settings → Postgres, set **History window** (see
   "Deleted data and restores" below) and Save.
2. Enable Auth. Copy the Auth URL exactly: it is `NEON_AUTH_BASE_URL` and the token issuer.
3. Create your own GitHub OAuth app (GitHub → Settings → Developer settings). Callback URL:
   `<Auth URL>/callback/github`. Put its id and secret into Neon Auth's GitHub provider.
4. Turn **off** every other sign-in method, email and password sign-up included. The pages offer only
   GitHub, but the Auth server accepts whatever is enabled.
5. Add the Worker's origin (`https://cloud.example.com`) to Auth's trusted domains.
6. Keep **localhost access** enabled: Neon only accepts `http://127.0.0.1` redirect addresses then.
   (Neon's production checklist may suggest turning it off. Desktop sign-in needs it.)
7. Enable the OAuth provider (Settings → Better Auth → OAuth provider):
   - Login page `https://cloud.example.com/auth/sign-in`
   - Consent page `https://cloud.example.com/auth/consent`
   - Resource URL `https://cloud.example.com/v1` (= `API_RESOURCE`)
   - Leave dynamic client registration and client ID metadata documents off.
8. Create an OAuth client: type **public**, the resource above, **skip consent off**, redirect URIs
   `http://127.0.0.1:47831/callback`, `…:47832/callback`, `…:47833/callback`. Its id is `OAUTH_CLIENT_ID`.

**Database**

9. Run the migrations with the owner's direct connection string:
   `DATABASE_URL=… bun cloud/scripts/migrate.ts`
10. Create the Worker's login **with SQL** (SQL Editor), not in the Console or API: roles made there get
    `neon_superuser`, which bypasses row-level security.
    ```sql
    create role mf_app login password '<long random password>' in role mf_api;
    select rolname, rolsuper, rolbypassrls from pg_roles where rolname in ('mf_app', 'mf_api'); -- all false
    ```

**Cloudflare**

11. Create Hyperdrive with `mf_app`'s direct connection string and **query caching off**:
    `wrangler hyperdrive create meatfirewall --connection-string="…" --caching-disabled`
    Caching would serve stale rows and could answer a revoked link.
12. In `wrangler.jsonc` fill in the Hyperdrive id, domain and `vars`. None of the vars is a secret.
    Set `placement.region` to `aws:` plus the Neon project's region (`aws:us-east-1`, say), so the
    Worker runs beside the database
    ([Cloudflare placement](https://developers.cloudflare.com/workers/configuration/placement/)).
13. `wrangler deploy` from `cloud/`. Keep invocation logs off.
14. Run the live test in docs/decisions/S5.md before the app depends on any of this.

## Deleted data and restores

Deleting removes rows from the live database, but Neon keeps history for the **History window**
(project Settings → Postgres; on paid plans default 1 day, up to 7 or 30; Free is fixed at up to
6 hours). Until it passes, deleted accounts, PRs and contexts can be restored. Set it to
**1 day**: enough to undo a bad migration. 0 removes the history and with it instant restore.
Say the chosen figure wherever you promise deletion.

After restoring a branch:

1. Run `scripts/after-restore.sql` as the owner, at once (SQL Editor, or `psql -f`). It gives every
   account a new `accountId`, so each Mac stops and asks, and removes every context link, since
   revoked ones may have come back.
2. Delete again what was deleted after the restore point. Neon keeps the earlier state as
   `<branch>_old_<timestamp>`: run this on both branches and compare, then delete from the restored
   branch the accounts missing from the old one:
   ```sql
   begin; alter table accounts no force row level security;
   select user_id from accounts order by 1; rollback;
   -- delete the same way, ending with: alter table accounts force row level security; commit;
   ```
   Deleted PRs cannot be told apart this way. Tell people to check and delete them again.
3. **Delete the `_old_` branch.** It still holds everything that was deleted, past the History window.

## API

All `/v1` routes need `Authorization: Bearer <access token>` except resolve. Times are Unix
milliseconds in sync, ISO 8601 strings elsewhere. Errors are
`{ "error": { "code", "message", "details?" } }`; go by the HTTP status and `details`.

| Route | Request | Success |
|---|---|---|
| `GET /v1/me` | | 200 `{ userId, accountId, createdAt, syncBytes, syncBytesLimit }`. Creates the account on first use |
| `DELETE /v1/me` | | 204. Deletes all data. The Neon Auth identity remains |
| `GET /v1/me/export` | | 200 NDJSON; complete only if the last line is `{"type":"end"}` |
| `POST /v1/sync/push` | `{ accountId, cursor, changes }` | 200 `{ results }`, one per change, in order |
| `GET /v1/sync/pull?accountId=&cursor=&limit=` | `cursor` defaults to `0`; `limit` default 100, max 200 | 200 `{ accountId, changes, cursor, hasMore }` |
| `POST /v1/contexts` | `{ accountId, prId, context, expiresInDays? }` (default 90, max 365) | 201 `{ id, token, expiresAt }`. The token is shown once |
| `GET /v1/contexts` | | 200 `{ links: [{ id, prId, createdAt, expiresAt, revokedAt }] }`, live ones first, `revokedAt` null if live. Never tokens. At most 5000 |
| `DELETE /v1/contexts/:id` | | 204 (again if already revoked), 404 if not yours |
| `GET /v1/contexts/resolve` | Token in `X-MeatFirewall-Link`. No sign-in | 200 `{ context, createdAt, expiresAt }`, else 404 |

Other statuses: 400 bad envelope (`details.fields`), 401 sign in again, 409 reset (below), 413 body or
context too large, or too many contexts or links, 415 not JSON, 429 slow down.

### Changes

`schema.ts` is exact; `fixtures/6A/changes.json` has one of each as pushed. Objects are strict.

| Field | |
|---|---|
| `kind` | `pr`, `fileState`, `brief`, `chatMessage` |
| `prId` | 1–300 characters |
| key | `fileState`: `path`. `brief`: `path`, `chunkKey` (digits, `""` for a file brief). `chatMessage`: `id`. `path` is repository-relative; `prId` + `path` at most 2000 UTF-8 bytes |
| `updatedAt` | When this Mac last changed the record, ms. At most 5 minutes ahead of the server |
| `deleted` | `true`: a tombstone, no `data`. Not for chat |
| `base` | Optional, not for chat: the `seq` of the version this edit started from |
| `data` | Live only, at most 128 KB as JSON |

`data` by kind:

- `pr`: `url, owner, repo, number, agent, createdAt, branch?, contextComment?, submittedReview?, at?`
- `fileState`: `reviewed?, verdict?, progress?: { reviewed: number[], total }, at`
- `brief`: the shared `Brief`; `path` and `chunkIndex` must match the key
- `chatMessage`: the shared `ChatMessage` with status `done`, `stopped` or `error`; `id` and `prId` must match

**Field times.** `contextComment`, `submittedReview` (PR) and `reviewed`, `verdict`, `progress`
(file) each have their own time in `data.at`, under the same name: when that field was last changed.
A value must have a time. A time without a value means **cleared** (`reviewed` cannot be cleared:
its time needs a value). Neither means "I know nothing about it" and leaves the stored field alone.
Keep the times you pull and send them back unchanged for fields you did not edit. The PR's other
fields share the change's `updatedAt`.

**Who wins.** Per field for those five; per record for the other PR fields, briefs and tombstones.
A change whose `base` equals the stored `seq` wins whatever the clocks say (the stored time is then
moved past the old one). Otherwise the newer time wins and ties keep what is stored. A tombstone
must be newer than the newest time in the record. Chat is append-only.

**What the app must do**, since a Mac's clock may be behind. `base` alone does not cover two edits
made before the next sync, or another Mac changing a different field in between:

- The time of a new edit is `max(now, t + 1)`, where `t` is the newest time this Mac has seen for
  that field, pulled or its own. The same goes for `updatedAt` of briefs, PR records and deletions
  (for a deletion, `t` is the newest time in the record).
- When a pull brings a field this Mac has edited but not yet pushed, keep the local value and give it
  a new time by the same rule.
- Push a PR before the changes under it.

**Results.** `{ status, seq?, reason?, fields? }`:

- `applied`: something was stored. `unchanged`: nothing new. `stale`: something in it lost, nothing stored.
- `seq` is there only when the cloud now holds exactly what you sent: use it as the next `base`.
  Without it, pull before relying on a `base`. Never use a `seq` with data you did not get with it.
- `rejected`, with `reason`; the other changes are still stored:

| `reason` | | Retry |
|---|---|---|
| `invalid` | Wrong shape or path (`fields` names them) | No |
| `too_large` | `data` over 128 KB, or the stored record would be once this is merged in | No |
| `future_date` | A time more than 5 minutes ahead | After fixing the clock or the time |
| `pr_id_taken` | `prId` belongs to another owner/repo (`a-b/c#7` and `a/b-c#7`). Also its other changes in this push. Stop syncing that PR | No |
| `quota`, `item_limit` | Over `syncBytesLimit`, or 100,000 live records (200,000 with tombstones) | After deleting something |

NUL and unpaired surrogates in synced text are stored as U+FFFD. Contexts are kept byte for byte.
A push is at most 200 changes and 2 MB; split by size too.

**Deleting a PR** tombstones everything under it, however new, revokes its links and deletes its
contexts. Until the PR is pushed again (newer than the deletion), changes under it are `stale`.

### Cursors and resets

`cursor` is an opaque string: `0` before the first pull, then what the last pull returned. Send it
with every push too. Pulled changes are the pushed shape plus `seq`, without `base`; take `seq` off
before pushing one back. A file's pulled `updatedAt` is the newest of its times; when you push a
file, `updatedAt` only matters against a tombstone.

| 409 `details` | Meaning | Do |
|---|---|---|
| `reason: "account"` | The account was deleted, never made, or the database was restored | Stop syncing and ask. Do not call `/v1/me` and push on your own |
| `reason: "cursor", cause: "ahead"` | The server has lost data | Pull from `0`, keep local records, push again what it lacks |
| `reason: "cursor", cause: "expired"` | Deletions this Mac never saw have been purged | Pull from `0` to the end. Remove synced records the pull did not return, keep edits never sent, then push |

Tombstones hold no content and are purged 180 days after the deletion, during a later push. A Mac
that has pulled past them is unaffected; an older one gets `expired`. Push needs a cursor from a
finished pull once anything has been purged.

### Limits

Synced data: `SYNC_BYTES_PER_USER` (default 100 MB, keys plus data) and 100,000 live records
(200,000 counting tombstones until they are purged). Contexts: 5 MB each, 200 snapshots, 200 MB compressed, 20 links per snapshot.
Expired links and their contexts are removed at the next publish.

### Sign-in pages

If Neon Auth answers 429, the page says so with status 429 and `Retry-After` (Neon's, or 60).
