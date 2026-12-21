-- MeatFirewall Cloud, initial schema.
-- Run as the database owner (see README). The Worker never runs as the owner: every request
-- transaction does SET LOCAL ROLE mf_api and sets app.user_id, so row-level security applies
-- even if the connection was configured with a more powerful login by mistake.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'mf_api') then
    create role mf_api nologin;
  end if;
end $$;

-- One row per signed-in user. `epoch` changes when an account is deleted and made again, so a
-- device that has not heard about the deletion cannot quietly restore the data.
create table accounts (
  user_id    text primary key check (user_id <> ''),
  epoch      uuid not null default gen_random_uuid(),
  seq        bigint not null default 0,          -- per-user pull cursor
  bytes      bigint not null default 0,          -- sum of `size` over the four synced tables
  purged_seq bigint not null default 0,          -- highest seq of any tombstone purged so far
  created_at timestamptz not null default now()
);

create table prs (
  user_id    text not null references accounts (user_id) on delete cascade,
  pr_id      text not null,
  data       jsonb,
  deleted    boolean not null default false,
  updated_at bigint not null,                    -- client clock, ms; newest write wins
  seq        bigint not null,
  size       integer not null,                   -- bytes of key and data, counted against the quota
  deleted_at timestamptz,                        -- server time; tombstones are purged by it
  check (deleted = (deleted_at is not null)),
  primary key (user_id, pr_id),
  check (deleted = (data is null))
);

create table file_states (
  user_id    text not null references accounts (user_id) on delete cascade,
  pr_id      text not null,
  path       text not null,
  data       jsonb,
  deleted    boolean not null default false,
  updated_at bigint not null,
  seq        bigint not null,
  size       integer not null,                   -- bytes of key and data, counted against the quota
  deleted_at timestamptz,                        -- server time; tombstones are purged by it
  check (deleted = (deleted_at is not null)),
  primary key (user_id, pr_id, path),
  check (deleted = (data is null))
);

create table briefs (
  user_id    text not null references accounts (user_id) on delete cascade,
  pr_id      text not null,
  path       text not null,
  chunk_key  text not null default '',
  data       jsonb,
  deleted    boolean not null default false,
  updated_at bigint not null,
  seq        bigint not null,
  size       integer not null,                   -- bytes of key and data, counted against the quota
  deleted_at timestamptz,                        -- server time; tombstones are purged by it
  check (deleted = (deleted_at is not null)),
  primary key (user_id, pr_id, path, chunk_key),
  check (deleted = (data is null))
);

create table chat_messages (
  user_id    text not null references accounts (user_id) on delete cascade,
  id         text not null,
  pr_id      text not null,
  data       jsonb,
  deleted    boolean not null default false,
  updated_at bigint not null,
  seq        bigint not null,
  size       integer not null,                   -- bytes of key and data, counted against the quota
  deleted_at timestamptz,                        -- server time; tombstones are purged by it
  check (deleted = (deleted_at is not null)),
  primary key (user_id, id),
  check (deleted = (data is null))
);

create index prs_pull on prs (user_id, seq);
create index file_states_pull on file_states (user_id, seq);
create index briefs_pull on briefs (user_id, seq);
create index chat_messages_pull on chat_messages (user_id, seq);
create index chat_messages_pr on chat_messages (user_id, pr_id);
create index prs_purge on prs (user_id, deleted_at) where deleted;
create index file_states_purge on file_states (user_id, deleted_at) where deleted;
create index briefs_purge on briefs (user_id, deleted_at) where deleted;
create index chat_messages_purge on chat_messages (user_id, deleted_at) where deleted;

create table context_snapshots (
  id             uuid primary key default gen_random_uuid(),
  user_id        text not null references accounts (user_id) on delete cascade,
  pr_id          text not null,
  content        bytea not null check (octet_length(content) <= 5500000), -- gzip of at most 5 MB
  content_sha256 text not null,
  size_bytes     integer not null check (size_bytes between 1 and 5242880),
  created_at     timestamptz not null default now(),
  unique (user_id, id)
);
create index context_snapshots_dedupe on context_snapshots (user_id, content_sha256);

create table context_links (
  id          uuid primary key default gen_random_uuid(),
  user_id     text not null references accounts (user_id) on delete cascade,
  snapshot_id uuid,                              -- null once revoked
  pr_id       text not null,                     -- outlives the snapshot, for listing
  token_hash  text not null unique check (length(token_hash) = 64),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  -- composite: a link can only ever point at its own owner's snapshot (FK checks bypass RLS)
  foreign key (user_id, snapshot_id) references context_snapshots (user_id, id) on delete cascade
);
create index context_links_snapshot on context_links (snapshot_id);
create index context_links_owner on context_links (user_id, snapshot_id);
create index context_links_pr on context_links (user_id, pr_id);

do $$
declare t text;
begin
  foreach t in array array['accounts','prs','file_states','briefs','chat_messages','context_snapshots','context_links'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy owner on %I for all to mf_api '
      'using (user_id = (select nullif(current_setting(''app.user_id'', true), ''''))) '
      'with check (user_id = (select nullif(current_setting(''app.user_id'', true), '''')))', t);
    execute format('grant select, insert, update, delete on %I to mf_api', t);
  end loop;
end $$;

-- Anonymous link access: a transaction that sets app.link_hash (and no user) may read exactly
-- the live link with that hash and the snapshot it points at. Nothing else, and no writes.
create policy by_link on context_links for select to mf_api
  using (
    token_hash = (select nullif(current_setting('app.link_hash', true), ''))
    and revoked_at is null and expires_at > now()
  );

create policy by_link on context_snapshots for select to mf_api
  using (exists (
    select 1 from context_links l
    where l.snapshot_id = context_snapshots.id
      and l.token_hash = (select nullif(current_setting('app.link_hash', true), ''))
      and l.revoked_at is null and l.expires_at > now()
  ));

grant usage on schema public to mf_api;
