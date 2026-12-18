// Shared cleanup logic used by preview-delete.ts and delete.ts.
//
// Modeled closely on scripts/seed/teardown.mjs so the delete order matches
// the rest of this codebase's convention: wipe dependents, then the user.
// In particular — we never rely on cascade alone, because some tables
// (follows, collections, item_events, notifications.actor_ids) would be
// missed by a plain `auth.admin.deleteUser`.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { BOT_EMAIL_SUFFIX, normalizeTitle, REPO_ROOT } from './_shared.ts'

const IN_CHUNK = 100
const LIST_PAGE_SIZE = 200

export type Counts = Record<string, number>

export interface BotSnapshot {
  userIds: string[]
  emails: string[]
  recIds: string[]
  collectionIds: string[]
  commentIds: string[]
  // Items where every referencing recommendation belongs to a bot user,
  // AND the item is not present in scripts/seed/carlos-items.json.
  botOnlyItemIds: string[]
  // Avatar object keys (e.g. "<userId>/avatar.png") inside the avatars bucket.
  avatarPaths: string[]
}

// ── Carlos-items safelist ────────────────────────────────────────────────────
//
// Any item whose (category, normalized_title) matches a row in
// scripts/seed/carlos-items.json is Carlos's — the bot cleanup must never
// touch it, even if the only live recommendation pointing at it is a bot's.

interface CarlosItem { title: string; category: string; author_or_creator?: string; year?: number }

function loadCarlosSafelist(): Set<string> {
  try {
    const raw = readFileSync(join(REPO_ROOT, 'scripts', 'seed', 'carlos-items.json'), 'utf8')
    const items = JSON.parse(raw) as CarlosItem[]
    return new Set(items.map(it => `${it.category}::${normalizeTitle(it.title)}`))
  } catch {
    return new Set()
  }
}

const CARLOS_KEY = (category: string, title: string) => `${category}::${normalizeTitle(title)}`

// ── Helpers ──────────────────────────────────────────────────────────────────

async function listAllBotUsers(admin: SupabaseClient): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = []
  let page = 1
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: LIST_PAGE_SIZE })
    if (error) throw new Error(`listUsers failed: ${error.message}`)
    const users = data?.users ?? []
    for (const u of users) {
      if ((u.email ?? '').toLowerCase().endsWith(BOT_EMAIL_SUFFIX)) {
        out.push({ id: u.id, email: u.email ?? '' })
      }
    }
    if (users.length < LIST_PAGE_SIZE) break
    page++
  }
  return out
}

async function selectIdsIn(
  client: SupabaseClient, table: string, selectCol: string, filterCol: string, ids: string[],
): Promise<string[]> {
  if (!ids.length) return []
  const out: string[] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const slice = ids.slice(i, i + IN_CHUNK)
    const { data, error } = await client.from(table).select(selectCol).in(filterCol, slice)
    if (error) throw new Error(`select ${table}.${selectCol} IN (…): ${error.message}`)
    for (const row of data ?? []) out.push((row as Record<string, string>)[selectCol])
  }
  return out
}

async function countIn(
  client: SupabaseClient, table: string, filterCol: string, ids: string[],
): Promise<number> {
  if (!ids.length) return 0
  let total = 0
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const slice = ids.slice(i, i + IN_CHUNK)
    const { count, error } = await client
      .from(table)
      .select('*', { count: 'exact', head: true })
      .in(filterCol, slice)
    if (error) throw new Error(`count ${table}.${filterCol} IN (…): ${error.message}`)
    total += count ?? 0
  }
  return total
}

async function countEither(
  client: SupabaseClient, table: string, colA: string, colB: string, ids: string[],
): Promise<number> {
  return (await countIn(client, table, colA, ids)) + (await countIn(client, table, colB, ids))
}

async function deleteIn(
  client: SupabaseClient, table: string, filterCol: string, ids: string[],
): Promise<number> {
  if (!ids.length) return 0
  let total = 0
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const slice = ids.slice(i, i + IN_CHUNK)
    const { error, count } = await client
      .from(table)
      .delete({ count: 'exact' })
      .in(filterCol, slice)
    if (error) throw new Error(`delete ${table}.${filterCol} IN (…): ${error.message}`)
    total += count ?? 0
  }
  return total
}

// ── Snapshot ─────────────────────────────────────────────────────────────────
//
// Computes exactly what would be removed. Read-only — never deletes anything.

export async function snapshot(admin: SupabaseClient): Promise<BotSnapshot> {
  const users  = await listAllBotUsers(admin)
  const userIds = users.map(u => u.id)
  const emails  = users.map(u => u.email)

  if (!userIds.length) {
    return { userIds, emails, recIds: [], collectionIds: [], commentIds: [], botOnlyItemIds: [], avatarPaths: [] }
  }

  const recIds        = await selectIdsIn(admin, 'recommendations', 'id', 'user_id', userIds)
  const collectionIds = await selectIdsIn(admin, 'collections',     'id', 'user_id', userIds)
  const commentsByUser = await selectIdsIn(admin, 'comments', 'id', 'user_id',          userIds)
  const commentsByRec  = recIds.length ? await selectIdsIn(admin, 'comments', 'id', 'recommendation_id', recIds) : []
  const commentIds = Array.from(new Set([...commentsByUser, ...commentsByRec]))

  // ── Bot-only catalog items ────────────────────────────────────────────────
  //
  // Candidates = items referenced by any bot rec. An item is "bot-only" iff
  // every recommendation referencing it belongs to a bot user — then and only
  // then is it safe to delete. Items in the Carlos safelist are excluded.

  const safelist = loadCarlosSafelist()
  const candidateItemIds = recIds.length
    ? Array.from(new Set((await (async () => {
        const out: string[] = []
        for (let i = 0; i < recIds.length; i += IN_CHUNK) {
          const slice = recIds.slice(i, i + IN_CHUNK)
          const { data, error } = await admin.from('recommendations').select('item_id').in('id', slice)
          if (error) throw new Error(`select rec.item_id: ${error.message}`)
          for (const row of data ?? []) if (row.item_id) out.push(row.item_id as string)
        }
        return out
      })())))
    : []

  const botUserSet = new Set(userIds)
  const botOnlyItemIds: string[] = []

  for (let i = 0; i < candidateItemIds.length; i += IN_CHUNK) {
    const slice = candidateItemIds.slice(i, i + IN_CHUNK)
    // Pull metadata we need to check Carlos safelist.
    const { data: itemRows, error: iErr } = await admin
      .from('items')
      .select('id, category, title')
      .in('id', slice)
    if (iErr) throw new Error(`select items: ${iErr.message}`)

    // Pull every recommendation referencing any of these items, with its
    // owning user_id — we classify "bot-only" from this join.
    const { data: refRows, error: rErr } = await admin
      .from('recommendations')
      .select('item_id, user_id')
      .in('item_id', slice)
    if (rErr) throw new Error(`select recs by item: ${rErr.message}`)

    const nonBotByItem = new Map<string, boolean>()
    for (const row of refRows ?? []) {
      const itemId = row.item_id as string
      const userId = row.user_id as string
      if (!botUserSet.has(userId)) nonBotByItem.set(itemId, true)
    }

    for (const row of itemRows ?? []) {
      const r = row as { id: string; category: string; title: string }
      if (nonBotByItem.get(r.id)) continue               // non-bot still uses it
      if (safelist.has(CARLOS_KEY(r.category, r.title))) continue  // Carlos's list — never touch
      botOnlyItemIds.push(r.id)
    }
  }

  // ── Avatar file paths in the avatars bucket ───────────────────────────────
  //
  // Convention: {userId}/avatar.{ext}. We list the user's folder rather than
  // guessing the extension — storage list() returns the actual file names.

  const avatarPaths: string[] = []
  for (const id of userIds) {
    const { data: files } = await admin.storage.from('avatars').list(id)
    for (const f of files ?? []) avatarPaths.push(`${id}/${f.name}`)
  }

  return { userIds, emails, recIds, collectionIds, commentIds, botOnlyItemIds, avatarPaths }
}

// ── Preview counts (no writes) ───────────────────────────────────────────────

export async function previewCounts(admin: SupabaseClient, snap: BotSnapshot): Promise<Counts> {
  const c: Counts = {}
  c['auth.users']          = snap.userIds.length
  c['profiles']            = snap.userIds.length
  c['recommendations']     = snap.recIds.length
  c['collections']         = snap.collectionIds.length
  c['comments']            = snap.commentIds.length
  c['bot-only items']      = snap.botOnlyItemIds.length
  c['avatar files']        = snap.avatarPaths.length

  if (!snap.userIds.length) return c

  c['item_events']         = await countIn(admin, 'item_events', 'user_id', snap.userIds)
  c['comment_likes']       = await countIn(admin, 'comment_likes', 'user_id', snap.userIds)
                           + (snap.commentIds.length ? await countIn(admin, 'comment_likes', 'comment_id', snap.commentIds) : 0)
  c['likes']               = await countIn(admin, 'likes', 'user_id', snap.userIds)
                           + (snap.recIds.length ? await countIn(admin, 'likes', 'recommendation_id', snap.recIds) : 0)
  c['bookmarks']           = await countIn(admin, 'bookmarks', 'user_id', snap.userIds)
                           + (snap.recIds.length ? await countIn(admin, 'bookmarks', 'recommendation_id', snap.recIds) : 0)
  c['collection_items']    = snap.collectionIds.length ? await countIn(admin, 'collection_items', 'collection_id', snap.collectionIds) : 0
  c['follows']             = await countEither(admin, 'follows', 'follower_id', 'following_id', snap.userIds)
  c['notifications']       = await countIn(admin, 'notifications', 'user_id', snap.userIds)
                           + await countIn(admin, 'notifications', 'actor_id', snap.userIds)
  c['user_reports']        = await countEither(admin, 'user_reports', 'reporter_id', 'reported_user_id', snap.userIds)
  c['recommendation_reports']
                           = (snap.recIds.length ? await countIn(admin, 'recommendation_reports', 'recommendation_id', snap.recIds) : 0)
                           + await countIn(admin, 'recommendation_reports', 'reporter_id', snap.userIds)
  c['comment_reports']     = (snap.commentIds.length ? await countIn(admin, 'comment_reports', 'comment_id', snap.commentIds) : 0)
                           + await countIn(admin, 'comment_reports', 'reporter_id', snap.userIds)

  return c
}

export function printCounts(title: string, snap: BotSnapshot, counts: Counts): void {
  console.log(title)
  console.log('─────────────────────────────────────────────────────────')
  if (!snap.userIds.length) {
    console.log('No @bots.notable.test accounts found — nothing to clean up.')
    return
  }
  console.log(`Bot accounts (${snap.userIds.length}):`)
  for (const e of snap.emails) console.log(`  · ${e}`)
  console.log('')
  const tables = [
    'auth.users', 'profiles', 'recommendations', 'collections', 'comments',
    'item_events', 'comment_likes', 'likes', 'bookmarks', 'collection_items',
    'follows', 'notifications', 'user_reports', 'recommendation_reports',
    'comment_reports', 'bot-only items', 'avatar files',
  ]
  const maxLen = tables.reduce((m, t) => Math.max(m, t.length), 0)
  for (const t of tables) {
    const n = counts[t] ?? 0
    console.log(`  ${t.padEnd(maxLen)}  ${String(n).padStart(6)}`)
  }
}

// ── Actual delete (writes) ───────────────────────────────────────────────────

export async function deleteAll(admin: SupabaseClient, snap: BotSnapshot): Promise<Counts> {
  const c: Counts = {}
  const record = (k: string, n: number) => { c[k] = (c[k] ?? 0) + n }

  if (!snap.userIds.length) return c

  // 1. item_events — attributed to a bot user.
  record('item_events', await deleteIn(admin, 'item_events', 'user_id', snap.userIds))

  // 2. comment_likes — by bot OR on bot comments.
  record('comment_likes', await deleteIn(admin, 'comment_likes', 'user_id',    snap.userIds))
  record('comment_likes', await deleteIn(admin, 'comment_likes', 'comment_id', snap.commentIds))

  // 3. comment_reports — on bot comments OR by bots.
  record('comment_reports', await deleteIn(admin, 'comment_reports', 'comment_id',  snap.commentIds))
  record('comment_reports', await deleteIn(admin, 'comment_reports', 'reporter_id', snap.userIds))

  // 4. comments — by bot users OR on bot recs.
  record('comments', await deleteIn(admin, 'comments', 'user_id',           snap.userIds))
  record('comments', await deleteIn(admin, 'comments', 'recommendation_id', snap.recIds))

  // 5. likes — by bot OR on bot recs.
  record('likes', await deleteIn(admin, 'likes', 'user_id',           snap.userIds))
  record('likes', await deleteIn(admin, 'likes', 'recommendation_id', snap.recIds))

  // 6. bookmarks — by bot OR on bot recs.
  record('bookmarks', await deleteIn(admin, 'bookmarks', 'user_id',           snap.userIds))
  record('bookmarks', await deleteIn(admin, 'bookmarks', 'recommendation_id', snap.recIds))

  // 7. collection_items on bot collections.
  record('collection_items', await deleteIn(admin, 'collection_items', 'collection_id', snap.collectionIds))

  // 8. collections owned by bots.
  record('collections', await deleteIn(admin, 'collections', 'user_id', snap.userIds))

  // 9. notifications — scrub whole rows where bot is recipient or actor.
  record('notifications', await deleteIn(admin, 'notifications', 'user_id',  snap.userIds))
  record('notifications', await deleteIn(admin, 'notifications', 'actor_id', snap.userIds))

  // 10. recommendation_reports — by bots OR on bot recs.
  record('recommendation_reports', await deleteIn(admin, 'recommendation_reports', 'recommendation_id', snap.recIds))
  record('recommendation_reports', await deleteIn(admin, 'recommendation_reports', 'reporter_id',        snap.userIds))

  // 11. user_reports — either direction involves a bot.
  record('user_reports', await deleteIn(admin, 'user_reports', 'reporter_id',      snap.userIds))
  record('user_reports', await deleteIn(admin, 'user_reports', 'reported_user_id', snap.userIds))

  // 12. follows — either side involves a bot.
  record('follows', await deleteIn(admin, 'follows', 'follower_id',  snap.userIds))
  record('follows', await deleteIn(admin, 'follows', 'following_id', snap.userIds))

  // 13. recommendations — owned by bots.
  record('recommendations', await deleteIn(admin, 'recommendations', 'user_id', snap.userIds))

  // 14. bot-only catalog items (Carlos-safelisted items already excluded).
  record('bot-only items', await deleteIn(admin, 'items', 'id', snap.botOnlyItemIds))

  // 15. profiles.
  record('profiles', await deleteIn(admin, 'profiles', 'id', snap.userIds))

  // 16. auth users — Admin API, one at a time.
  let authDeleted = 0
  for (const id of snap.userIds) {
    const { error } = await admin.auth.admin.deleteUser(id)
    if (!error) authDeleted++
    else console.warn(`  ! auth.admin.deleteUser(${id}): ${error.message}`)
  }
  record('auth.users', authDeleted)

  // 17. avatar storage files — remove explicitly (storage isn't FK-linked).
  if (snap.avatarPaths.length) {
    const { error, data } = await admin.storage.from('avatars').remove(snap.avatarPaths)
    if (error) console.warn(`  ! avatars remove: ${error.message}`)
    else record('avatar files', data?.length ?? 0)
  }

  return c
}

export function printDeletedCounts(counts: Counts): void {
  console.log('\n─────────────────────────────────────────────────────────')
  console.log('DONE — bot cleanup summary')
  console.log('─────────────────────────────────────────────────────────')
  const tables = [
    'item_events', 'comment_likes', 'comment_reports', 'comments',
    'likes', 'bookmarks', 'collection_items', 'collections',
    'notifications', 'recommendation_reports', 'user_reports',
    'follows', 'recommendations', 'bot-only items', 'profiles', 'auth.users',
    'avatar files',
  ]
  const maxLen = tables.reduce((m, t) => Math.max(m, t.length), 0)
  for (const t of tables) {
    if (counts[t] === undefined) continue
    console.log(`  ${t.padEnd(maxLen)}  ${String(counts[t]).padStart(6)} row(s) deleted`)
  }
  console.log('')
}
