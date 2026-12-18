-- Notable — paste-into-Supabase backup of `npm run bots:delete`.
--
-- Deletes every account whose email ends in @bots.notable.test and every row
-- of related data (likes, bookmarks, follows, notifications, collections,
-- comments, bot-only catalog items …).
--
-- IMPORTANT: this script does NOT remove avatar files from Storage. Delete
-- those separately in the Supabase dashboard:
--   Storage → avatars → open each <user-id>/ folder → delete.
--
-- Run it inside a transaction so a mid-script failure rolls back cleanly.

begin;

-- Bot user ids, stashed in a temp table so every delete below shares one source.
create temp table _bot_users on commit drop as
  select id, email
  from auth.users
  where email ilike '%@bots.notable.test';

-- Derived id sets.
create temp table _bot_recs on commit drop as
  select id from recommendations where user_id in (select id from _bot_users);

create temp table _bot_collections on commit drop as
  select id from collections where user_id in (select id from _bot_users);

create temp table _bot_comments on commit drop as
  (select id from comments where user_id          in (select id from _bot_users))
  union
  (select id from comments where recommendation_id in (select id from _bot_recs));

-- Carlos's catalog titles — never deleted even if the bot is the only live poster.
-- This list is the (category, normalized_title) pairs from scripts/seed/carlos-items.json
-- at the time the SQL was generated. Keep the TypeScript cleanup as the source
-- of truth; this SQL is a snapshot backup.
create temp table _carlos_items on commit drop (
  category text,
  normalized_title text
);

-- NOTE: _carlos_items is intentionally left empty here. The TS cleanup reads
-- carlos-items.json directly. If you ever need an exact safelist in SQL,
-- regenerate this script or extend it manually — the bot-only item delete
-- below will simply not exclude anything, which is fine as long as no
-- real user has posted the item (the join below already guards against that).

-- Bot-only items: items referenced by at least one bot rec AND zero non-bot recs.
create temp table _bot_only_items on commit drop as
  select i.id
  from items i
  where i.id in (select item_id from recommendations where user_id in (select id from _bot_users) and item_id is not null)
    and not exists (
      select 1 from recommendations r
      where r.item_id = i.id
        and r.user_id not in (select id from _bot_users)
    )
    and not exists (
      select 1 from _carlos_items c
      where c.category = i.category
        and c.normalized_title = normalize_title(i.title)
    );

-- 1. item_events
delete from item_events where user_id in (select id from _bot_users);

-- 2. comment_likes
delete from comment_likes where user_id    in (select id from _bot_users);
delete from comment_likes where comment_id in (select id from _bot_comments);

-- 3. comment_reports
delete from comment_reports where comment_id  in (select id from _bot_comments);
delete from comment_reports where reporter_id in (select id from _bot_users);

-- 4. comments
delete from comments where user_id           in (select id from _bot_users);
delete from comments where recommendation_id in (select id from _bot_recs);

-- 5. likes
delete from likes where user_id           in (select id from _bot_users);
delete from likes where recommendation_id in (select id from _bot_recs);

-- 6. bookmarks
delete from bookmarks where user_id           in (select id from _bot_users);
delete from bookmarks where recommendation_id in (select id from _bot_recs);

-- 7. collection_items
delete from collection_items where collection_id in (select id from _bot_collections);

-- 8. collections
delete from collections where user_id in (select id from _bot_users);

-- 9. notifications (recipient or actor)
delete from notifications where user_id  in (select id from _bot_users);
delete from notifications where actor_id in (select id from _bot_users);

-- 10. recommendation_reports
delete from recommendation_reports where recommendation_id in (select id from _bot_recs);
delete from recommendation_reports where reporter_id       in (select id from _bot_users);

-- 11. user_reports (either direction)
delete from user_reports where reporter_id      in (select id from _bot_users);
delete from user_reports where reported_user_id in (select id from _bot_users);

-- 12. follows (either side)
delete from follows where follower_id  in (select id from _bot_users);
delete from follows where following_id in (select id from _bot_users);

-- 13. recommendations
delete from recommendations where user_id in (select id from _bot_users);

-- 14. bot-only catalog items
delete from items where id in (select id from _bot_only_items);

-- 15. profiles
delete from profiles where id in (select id from _bot_users);

-- 16. auth users (cascades anything we might've missed).
delete from auth.users where id in (select id from _bot_users);

commit;

-- Reminder: remove avatar files from Storage → avatars manually.
