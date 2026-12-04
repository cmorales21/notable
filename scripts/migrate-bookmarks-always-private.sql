-- Notable — Bookmarks are always private
-- Run this in the Supabase SQL editor (Dashboard → SQL Editor → New Query).
-- Safe to run multiple times.
--
-- What this does:
--   1. Tightens the bookmarks SELECT policy to owner-only.
--      The previous policy allowed non-owners to read bookmarks when the
--      owner had not opted into bookmarks_private — i.e. it was "public by
--      default." This migration removes the toggle entirely at the DB level:
--      nobody except the owner can SELECT a bookmark row, period.
--   2. Removes the bookmark-notification trigger + function. Bookmark events
--      must never be observable to the post author, because that would
--      reveal who saved it.
--   3. Deletes every existing `type = 'bookmark'` notification row.
--   4. Backfills `bookmarks_private = true` on every profile and flips the
--      column default to true. The column is vestigial after the policy
--      change — nothing reads it anymore — but defense-in-depth: if any
--      future reader lands on it, they see the safe answer.
--
-- Notes:
--   • Bookmark data itself is NOT deleted. Users keep their saved items.
--   • The `bookmarks_private` column is intentionally left in place
--     (reversible, cheap). Drop it later if you want.
--   • The `bookmark` value is intentionally left in the notifications.type
--     CHECK constraint. No new rows will ever be inserted (trigger is gone),
--     and leaving the value avoids tripping the constraint if any old row
--     somehow lingers.

-- ── 1. Bookmarks SELECT policy — owner only ───────────────────────────────────

drop policy if exists "Enable read access for all users"        on bookmarks;
drop policy if exists "Anyone can view bookmarks"               on bookmarks;
drop policy if exists "Users can view bookmarks"                on bookmarks;
drop policy if exists "Bookmarks are viewable by everyone"      on bookmarks;
drop policy if exists "Bookmarks are viewable by allowed users" on bookmarks;
drop policy if exists "Public bookmarks are visible"            on bookmarks;
drop policy if exists "Bookmarks are owner-only"                on bookmarks;
drop policy if exists "bookmarks_select"                        on bookmarks;

create policy "Bookmarks are owner-only"
  on bookmarks for select
  using (auth.uid() = user_id);

-- ── 2. Remove bookmark-notification trigger + function ───────────────────────

drop trigger  if exists trg_notify_bookmark on bookmarks;
drop function if exists fn_notify_bookmark();

-- ── 3. Delete existing bookmark notifications ────────────────────────────────

delete from notifications where type = 'bookmark';

-- ── 4. Backfill bookmarks_private = true + flip default ──────────────────────

update profiles set bookmarks_private = true where bookmarks_private is distinct from true;
alter table profiles alter column bookmarks_private set default true;
