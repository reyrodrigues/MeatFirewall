-- Run as the database owner straight after restoring a branch (README, "Deleted data and restores").
-- A restore brings back revoked links and deleted data, and reuses sync version numbers.
begin;
alter table accounts no force row level security;
alter table context_links no force row level security;
alter table context_snapshots no force row level security;

-- Every Mac is told its account changed: it stops syncing and asks before doing anything.
update accounts set epoch = gen_random_uuid();
-- Every link stops working, since there is no telling which had been revoked. People publish again.
delete from context_links;
delete from context_snapshots;

alter table accounts force row level security;
alter table context_links force row level security;
alter table context_snapshots force row level security;
commit;
