-- Maintain per-account row counters so sync pushes do not scan all four tables under FOR UPDATE.

alter table accounts
  add column live_count  integer not null default 0,
  add column total_count integer not null default 0;

-- Temporarily lift FORCE RLS so a non-BYPASSRLS table owner backfills every account.
alter table accounts no force row level security;
alter table prs no force row level security;
alter table file_states no force row level security;
alter table briefs no force row level security;
alter table chat_messages no force row level security;

update accounts a set
  live_count = (
    (select count(*) from prs where user_id = a.user_id and not deleted) +
    (select count(*) from file_states where user_id = a.user_id and not deleted) +
    (select count(*) from briefs where user_id = a.user_id and not deleted) +
    (select count(*) from chat_messages where user_id = a.user_id and not deleted)
  ),
  total_count = (
    (select count(*) from prs where user_id = a.user_id) +
    (select count(*) from file_states where user_id = a.user_id) +
    (select count(*) from briefs where user_id = a.user_id) +
    (select count(*) from chat_messages where user_id = a.user_id)
  );

alter table accounts force row level security;
alter table prs force row level security;
alter table file_states force row level security;
alter table briefs force row level security;
alter table chat_messages force row level security;
