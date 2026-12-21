# MeatFirewall Cloud

Optional sync and context links: a Hono app on a Cloudflare Worker, Neon Postgres behind
Hyperdrive, Neon Auth for sign-in. Nothing here has been deployed.

```bash
bun run --cwd cloud typecheck
bun run --cwd cloud test          # PGlite running the real migrations; no network
```

## Setup by hand

`wrangler` is not yet a dependency of this package (see docs/reports/6A.md). Try changes on a Neon
branch first. Each branch has its own Auth URL, OAuth clients and settings.

**Decide first** (plan §11): a Cloudflare Worker in front of Neon; that the service can technically
read synced data; the domain.

**Neon**

1. Create a project on AWS, without IP Allow or Private Networking (Neon Auth needs both off).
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
13. `wrangler deploy` from `cloud/`. Keep invocation logs off.
14. Run the live test in docs/decisions/S5.md before the app depends on any of this.

## API

All `/v1` routes need `Authorization: Bearer <access token>` except resolve. Errors are
`{ "error": { "code", "message", "details?" } }`; go by the HTTP status.

| Route | Notes |
|---|---|
| `GET /v1/me` | Creates the account on first use. Returns `accountId`; store it |
| `DELETE /v1/me` | Deletes all data. The Neon Auth identity remains |
| `GET /v1/me/export` | NDJSON; complete only if the last line is `{"type":"end"}` |
| `POST /v1/sync/push` | `{ accountId, changes }`, ≤200 changes, ≤2 MB, ≤128 KB each. Result per change: `applied`, `unchanged`, `stale` |
| `GET /v1/sync/pull?cursor=&limit=` | `limit` ≤200. Returns `accountId, changes, cursor, hasMore` |
| `POST /v1/contexts` | `{ accountId, prId, context, expiresInDays? }` (default 90, max 365). Returns `id, token, expiresAt`; the token is shown once |
| `DELETE /v1/contexts/:id` | Revoke. The stored context goes with its last link |
| `GET /v1/contexts/resolve` | Token in `X-MeatFirewall-Link`. No sign-in |

A `409` with `details.reason = "account"` means the account was deleted or never made. The app must
stop syncing and ask, not call `/v1/me` and push again on its own.

The shape of each change is `src/schema.ts`; examples are in `fixtures/6A/changes.json`.
