// Notable — test-persona creator.
//
// Reads a persona definition from scripts/bots/personas/<name>.json, then:
//   1. Creates (or reuses) the login account via the Supabase Admin API.
//   2. Upserts the public profile (name, handle, bio, is_onboarded = true).
//   3. Generates a 512×512 solid-color PNG and uploads it to the avatars bucket.
//   4. Signs in AS the persona (anon client + password) and posts each
//      recommendation, exactly as the ➕ flow does from the browser.
//
// Safety rails:
//   - Refuses any persona whose email isn't @bots.notable.test.
//   - Dry run first: prints a per-post plan and waits for confirmation.
//   - Idempotent: reusing an existing auth user / profile / avatar / post
//     is always a no-op.
//
// Run with:
//   npm run bots:create -- maya

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  BOT_EMAIL_SUFFIX, PERSONAS_DIR,
  readEnvFile, upsertEnvVar,
  adminClient, anonClient,
  normalizeTitle, validateImage, solidPng, prompt,
} from './_shared.ts'

// ── Persona file shape ───────────────────────────────────────────────────────

type Category = 'books' | 'movies' | 'music' | 'podcasts'

interface PostSpec {
  category: Category
  title: string
  creator: string
  words: string
}

interface Persona {
  name: string
  handle: string
  email: string
  bio: string
  avatarColor: string
  posts: PostSpec[]
}

// ── Catalog match ────────────────────────────────────────────────────────────

interface CatalogItem {
  id: string
  title: string
  author_or_creator: string | null
  image_url: string | null
  outbound_url: string | null
  external_id: string | null
  external_source: string | null
}

// Pull candidates for this normalized title + category and pick the one whose
// creator string best matches. Returns null if no plausible match exists.
async function findCatalogItem(
  admin: SupabaseClient,
  post: PostSpec,
): Promise<CatalogItem | null> {
  const norm = normalizeTitle(post.title)
  const { data, error } = await admin
    .from('items')
    .select('id, title, author_or_creator, image_url, outbound_url, external_id, external_source')
    .eq('category', post.category)
    .eq('normalized_title', norm)
    .limit(10)
  if (error || !data?.length) return null

  const wanted = normalizeTitle(post.creator)
  const scored = data.map(row => {
    const got = normalizeTitle(row.author_or_creator ?? '')
    let score = 0
    if (got && wanted && got === wanted) score += 3
    else if (got && wanted && (got.includes(wanted) || wanted.includes(got))) score += 1
    return { row: row as CatalogItem, score }
  }).sort((a, b) => b.score - a.score)

  // Even a zero-score row is a legitimate title+category match — the catalog
  // is small enough that false positives are vanishingly rare.
  return scored[0]?.row ?? null
}

// ── External search ──────────────────────────────────────────────────────────
//
// These mirror the field shapes produced by src/app/api/search/*. The
// in-app music search returns songs, but Maya's music posts are *album*
// titles, so for music we hit iTunes with entity=album (same pattern as
// scripts/seed/seed-music.ts). Same story for podcasts → entity=podcast.

interface ExternalHit {
  externalId: string
  externalSource: 'google_books' | 'tmdb' | 'itunes'
  outbound_partner: 'open_library' | 'tmdb' | 'apple'
  title: string
  creator: string | null
  year: number | null
  image: string | null
  outboundUrl: string | null
}

async function fetchExternal(post: PostSpec, tmdbKey: string | undefined): Promise<ExternalHit | null> {
  const query = `${post.title} ${post.creator}`.trim()

  if (post.category === 'books') {
    return fetchOpenLibrary(query, post)
  }
  if (post.category === 'music') {
    return fetchItunes(query, 'album', 'music')
  }
  if (post.category === 'podcasts') {
    return fetchItunes(query, 'podcast', 'podcasts')
  }
  if (post.category === 'movies') {
    if (!tmdbKey) {
      console.warn(`    ! TMDB_API_KEY missing — can't fetch cover for "${post.title}".`)
      return null
    }
    return fetchTmdb(post.title, post.creator, tmdbKey)
  }
  return null
}

async function fetchOpenLibrary(query: string, post: PostSpec): Promise<ExternalHit | null> {
  try {
    const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=5&fields=key,title,author_name,cover_i,first_publish_year&language=eng`
    const res = await fetch(url)
    if (!res.ok) return null
    const json = await res.json() as { docs?: Array<Record<string, unknown>> }
    const wantedAuthor = normalizeTitle(post.creator)
    const wantedTitle  = normalizeTitle(post.title)
    const docs = (json.docs ?? [])
      .filter(d => d.cover_i != null)
      // Prefer hits whose title and author match.
      .sort((a, b) => scoreBook(b, wantedTitle, wantedAuthor) - scoreBook(a, wantedTitle, wantedAuthor))
    const hit = docs[0]
    if (!hit) return null
    const key = String(hit.key)
    return {
      externalId: key,
      externalSource: 'google_books', // Notable's src/lib/items.ts uses this partner key for the "books" category regardless of upstream provider — stay consistent.
      outbound_partner: 'open_library',
      title: (hit.title as string) ?? post.title,
      creator: ((hit.author_name as string[] | undefined) ?? [])[0] ?? post.creator ?? null,
      year: (hit.first_publish_year as number | null) ?? null,
      image: `https://covers.openlibrary.org/b/id/${hit.cover_i}-L.jpg`,
      outboundUrl: `https://openlibrary.org${key}`,
    }
  } catch { return null }
}

function scoreBook(doc: Record<string, unknown>, wantedTitle: string, wantedAuthor: string): number {
  const t = normalizeTitle(String(doc.title ?? ''))
  const authors = ((doc.author_name as string[] | undefined) ?? []).map(normalizeTitle)
  let score = 0
  if (t === wantedTitle) score += 3
  else if (t.includes(wantedTitle) || wantedTitle.includes(t)) score += 1
  if (authors.some(a => a === wantedAuthor)) score += 3
  else if (authors.some(a => a.includes(wantedAuthor) || wantedAuthor.includes(a))) score += 1
  return score
}

async function fetchItunes(query: string, entity: 'album' | 'podcast', _cat: 'music' | 'podcasts'): Promise<ExternalHit | null> {
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=${entity}&limit=5&country=US`
    const res = await fetch(url)
    if (!res.ok) return null
    const json = await res.json() as { results?: Array<Record<string, unknown>> }
    const hit = (json.results ?? [])[0]
    if (!hit?.artworkUrl100) return null
    const image = String(hit.artworkUrl100).replace('100x100', '600x600')
    const isAlbum = entity === 'album'
    const id = String(isAlbum ? hit.collectionId : hit.collectionId)
    return {
      externalId: id,
      externalSource: 'itunes',
      outbound_partner: 'apple',
      title: String(isAlbum ? hit.collectionName : hit.collectionName) ?? query,
      creator: (hit.artistName as string | undefined) ?? null,
      year: hit.releaseDate ? parseInt(String(hit.releaseDate).slice(0, 4), 10) || null : null,
      image,
      outboundUrl: (hit.collectionViewUrl as string | undefined) ?? null,
    }
  } catch { return null }
}

async function fetchTmdb(title: string, creator: string, apiKey: string): Promise<ExternalHit | null> {
  try {
    const url = `https://api.themoviedb.org/3/search/movie?query=${encodeURIComponent(title)}&page=1&language=en-US`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } })
    if (!res.ok) return null
    const json = await res.json() as { results?: Array<Record<string, unknown>> }
    const withPoster = (json.results ?? []).filter(r => r.poster_path)
    if (!withPoster.length) return null
    const hit = withPoster[0] // TMDB's relevance ranking is reliable for a simple title query.
    const id = String(hit.id)
    const year = hit.release_date ? parseInt(String(hit.release_date).slice(0, 4), 10) || null : null
    return {
      externalId: `movie-${id}`,
      externalSource: 'tmdb',
      outbound_partner: 'tmdb',
      title: (hit.title as string) ?? title,
      creator: creator || null,
      year,
      image: `https://image.tmdb.org/t/p/w500${hit.poster_path}`,
      outboundUrl: `https://www.themoviedb.org/movie/${id}`,
    }
  } catch { return null }
}

// ── Catalog insert ───────────────────────────────────────────────────────────

async function insertCatalogItem(bot: SupabaseClient, hit: ExternalHit, post: PostSpec): Promise<CatalogItem | null> {
  const row = {
    title:             hit.title,
    normalized_title:  normalizeTitle(hit.title),
    category:          post.category,
    image_url:         hit.image,
    author_or_creator: hit.creator,
    year:              hit.year,
    external_id:       hit.externalId,
    external_source:   hit.externalSource,
    outbound_url:      hit.outboundUrl,
    outbound_partner:  hit.outbound_partner,
    outbound_urls:     hit.outboundUrl ? { [hit.outbound_partner]: hit.outboundUrl } : {},
  }
  const { data, error } = await bot
    .from('items')
    .insert(row)
    .select('id, title, author_or_creator, image_url, outbound_url, external_id, external_source')
    .single()
  if (error) {
    // Race or dup: another path inserted this one concurrently. Fall back to a
    // second catalog lookup so the caller can still get an item id.
    const { data: again } = await bot
      .from('items')
      .select('id, title, author_or_creator, image_url, outbound_url, external_id, external_source')
      .eq('external_id', hit.externalId)
      .eq('external_source', hit.externalSource)
      .maybeSingle()
    return (again as CatalogItem | null) ?? null
  }
  return data as CatalogItem
}

// ── Already-posted guard ─────────────────────────────────────────────────────

async function hasPost(bot: SupabaseClient, userId: string, post: PostSpec): Promise<boolean> {
  const { data } = await bot
    .from('recommendations')
    .select('id')
    .eq('user_id', userId)
    .eq('category', post.category)
    .ilike('title', post.title)
    .maybeSingle()
  return !!data
}

// ── Per-post plan ────────────────────────────────────────────────────────────

type Plan =
  | { kind: 'skip-existing-post' }
  | { kind: 'reuse-catalog';  item: CatalogItem }
  | { kind: 'new-catalog';    hit: ExternalHit }
  | { kind: 'skip-no-cover';  reason: string }

async function planPost(
  admin: SupabaseClient,
  anon: SupabaseClient,
  userId: string | null,
  post: PostSpec,
  tmdbKey: string | undefined,
): Promise<Plan> {
  if (userId) {
    const posted = await hasPost(anon, userId, post)
    if (posted) return { kind: 'skip-existing-post' }
  }

  const catalog = await findCatalogItem(admin, post)
  if (catalog) {
    const ok = catalog.image_url ? await validateImage(catalog.image_url) : false
    if (ok) return { kind: 'reuse-catalog', item: catalog }
    // Fall through — catalog match exists but image broke; fetch fresh.
  }

  const hit = await fetchExternal(post, tmdbKey)
  if (!hit || !hit.image) return { kind: 'skip-no-cover', reason: 'no result from external search' }
  const good = await validateImage(hit.image)
  if (!good) return { kind: 'skip-no-cover', reason: 'cover URL did not validate' }
  return { kind: 'new-catalog', hit }
}

// ── Auth + profile ───────────────────────────────────────────────────────────

async function findAuthUser(admin: SupabaseClient, email: string): Promise<{ id: string } | null> {
  const perPage = 200
  let page = 1
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage })
    if (error) throw new Error(`listUsers failed: ${error.message}`)
    const users = data?.users ?? []
    const match = users.find(u => (u.email ?? '').toLowerCase() === email.toLowerCase())
    if (match) return { id: match.id }
    if (users.length < perPage) return null
    page++
  }
}

async function ensureAuthUser(
  admin: SupabaseClient,
  env: Record<string, string>,
  persona: Persona,
  passwordEnvKey: string,
): Promise<{ userId: string; password: string; created: boolean }> {
  const existing = await findAuthUser(admin, persona.email)
  if (existing) {
    const existingPassword = env[passwordEnvKey]
    if (!existingPassword) {
      // We have no saved password for an account that already exists. Rotate
      // and persist a fresh one so we can sign in as the bot going forward.
      const fresh = randomBytes(24).toString('base64url')
      const { error: updErr } = await admin.auth.admin.updateUserById(existing.id, { password: fresh })
      if (updErr) throw new Error(`Password reset failed for ${persona.email}: ${updErr.message}`)
      upsertEnvVar(passwordEnvKey, fresh)
      return { userId: existing.id, password: fresh, created: false }
    }
    return { userId: existing.id, password: existingPassword, created: false }
  }

  const password = randomBytes(24).toString('base64url')
  const { data, error } = await admin.auth.admin.createUser({
    email: persona.email,
    password,
    email_confirm: true,
    user_metadata: { full_name: persona.name, handle: persona.handle },
  })
  if (error || !data?.user) {
    throw new Error(`createUser failed for ${persona.email}: ${error?.message ?? 'unknown'}`)
  }
  upsertEnvVar(passwordEnvKey, password)
  return { userId: data.user.id, password, created: true }
}

async function upsertProfile(admin: SupabaseClient, userId: string, persona: Persona): Promise<void> {
  const { data: existing } = await admin
    .from('profiles')
    .select('id')
    .eq('id', userId)
    .maybeSingle()

  const patch = {
    name:         persona.name,
    handle:       persona.handle,
    bio:          persona.bio,
    is_onboarded: true,
    email:        persona.email,
  }

  if (existing) {
    const { error } = await admin.from('profiles').update(patch).eq('id', userId)
    if (error) throw new Error(`Profile update failed: ${error.message}`)
  } else {
    const { error } = await admin.from('profiles').insert({ id: userId, ...patch })
    if (error) throw new Error(`Profile insert failed: ${error.message}`)
  }
}

async function ensureAvatar(admin: SupabaseClient, userId: string, hex: string): Promise<void> {
  const path = `${userId}/avatar.png`
  const png = solidPng(512, hex)
  const { error: upErr } = await admin.storage
    .from('avatars')
    .upload(path, png, { upsert: true, contentType: 'image/png' })
  if (upErr) throw new Error(`Avatar upload failed: ${upErr.message}`)
  const { data: pub } = admin.storage.from('avatars').getPublicUrl(path)
  const { error: updErr } = await admin.from('profiles').update({ avatar_url: pub.publicUrl }).eq('id', userId)
  if (updErr) throw new Error(`avatar_url patch failed: ${updErr.message}`)
}

// ── Posting ──────────────────────────────────────────────────────────────────

async function signInAsBot(anon: SupabaseClient, email: string, password: string): Promise<string> {
  const { data, error } = await anon.auth.signInWithPassword({ email, password })
  if (error || !data?.user) {
    throw new Error(`signInWithPassword failed for ${email}: ${error?.message ?? 'no user'}`)
  }
  return data.user.id
}

async function createPost(
  bot: SupabaseClient,
  userId: string,
  post: PostSpec,
  itemId: string,
  imageUrl: string | null,
  externalUrl: string | null,
): Promise<void> {
  const { error } = await bot.from('recommendations').insert({
    user_id:      userId,
    category:     post.category,
    title:        post.title,
    description:  post.words,
    image_url:    imageUrl,
    external_url: externalUrl,
    item_id:      itemId,
  })
  if (error) throw new Error(`recommendations insert failed ("${post.title}"): ${error.message}`)
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const arg = process.argv[2]
  if (!arg) {
    console.error('Usage: npm run bots:create -- <persona-name>  (e.g. maya)')
    process.exit(1)
  }

  const personaPath = join(PERSONAS_DIR, `${arg}.json`)
  let persona: Persona
  try {
    persona = JSON.parse(readFileSync(personaPath, 'utf8')) as Persona
  } catch (err) {
    console.error(`Could not read persona file at ${personaPath}: ${(err as Error).message}`)
    process.exit(1)
  }

  if (!persona.email.endsWith(BOT_EMAIL_SUFFIX)) {
    console.error(`REFUSED: ${persona.email} does not end in ${BOT_EMAIL_SUFFIX}.`)
    console.error('Test personas MUST use this suffix so the cleanup script can identify them.')
    process.exit(1)
  }

  const env = readEnvFile()
  const passwordEnvKey = `BOT_${arg.toUpperCase()}_PASSWORD`
  const admin = adminClient(env)
  const anon  = anonClient(env)

  // ── Dry run plan ──────────────────────────────────────────────────────────

  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`Notable — create-persona (DRY RUN) — ${arg}`)
  console.log('─────────────────────────────────────────────────────────')

  const existing = await findAuthUser(admin, persona.email)
  console.log(`\nAccount:  ${persona.email}`)
  console.log(`          ${existing ? 'already exists — will reuse' : 'will be created fresh'}`)
  console.log(`          Profile: @${persona.handle} · ${persona.name}`)
  console.log(`          Avatar:  solid ${persona.avatarColor} 512×512 PNG`)

  console.log(`\nPosts (${persona.posts.length}):`)

  const plans: Plan[] = []
  for (const [i, post] of persona.posts.entries()) {
    process.stdout.write(`  ${String(i + 1).padStart(2)}. [${post.category}] ${post.title} — ${post.creator} … `)
    const plan = await planPost(admin, anon, existing?.id ?? null, post, env.TMDB_API_KEY)
    plans.push(plan)
    switch (plan.kind) {
      case 'skip-existing-post':
        console.log('already posted — skip')
        break
      case 'reuse-catalog':
        console.log(`reuse existing catalog item (${plan.item.id.slice(0, 8)})`)
        break
      case 'new-catalog':
        console.log(`new catalog item — cover: ${plan.hit.image}`)
        break
      case 'skip-no-cover':
        console.log(`SKIP (${plan.reason})`)
        break
    }
  }

  console.log('\nReady to run the actions above.')
  const ans = (await prompt('Go ahead? [yes/no] ')).toLowerCase()
  if (ans !== 'y' && ans !== 'yes') {
    console.log('Aborted. Nothing was changed.')
    return
  }

  // ── Execute ───────────────────────────────────────────────────────────────

  console.log('\n─────────────────────────────────────────────────────────')
  console.log('Executing…')
  console.log('─────────────────────────────────────────────────────────')

  const auth = await ensureAuthUser(admin, env, persona, passwordEnvKey)
  console.log(`  ✓ auth user ${auth.created ? 'created' : 'reused'} (${auth.userId.slice(0, 8)})`)
  if (auth.created) console.log(`  ✓ password saved to .env.local as ${passwordEnvKey}`)

  await upsertProfile(admin, auth.userId, persona)
  console.log('  ✓ profile upserted (is_onboarded = true)')

  await ensureAvatar(admin, auth.userId, persona.avatarColor)
  console.log('  ✓ avatar uploaded')

  // Switch to Maya's own session for every content write.
  const sessionId = await signInAsBot(anon, persona.email, auth.password)
  if (sessionId !== auth.userId) {
    throw new Error(`Signed-in user ${sessionId} doesn't match created user ${auth.userId} — aborting.`)
  }
  console.log(`  ✓ signed in as @${persona.handle} (user session, like a real person)`)

  const summary = { posted: 0, skippedExisting: 0, skippedNoCover: [] as string[] }

  for (const [i, post] of persona.posts.entries()) {
    const plan = plans[i]
    const label = `[${post.category}] ${post.title}`
    if (plan.kind === 'skip-existing-post') {
      console.log(`  • ${label} — already posted; skipped`)
      summary.skippedExisting++
      continue
    }
    if (plan.kind === 'skip-no-cover') {
      console.log(`  • ${label} — SKIPPED (${plan.reason})`)
      summary.skippedNoCover.push(`${label} (${plan.reason})`)
      continue
    }

    let item: CatalogItem | null
    if (plan.kind === 'reuse-catalog') {
      item = plan.item
    } else {
      // Re-check the catalog one more time inside Maya's session, in case an
      // identical item was added between planning and now.
      item = await findCatalogItem(anon, post)
      if (!item) {
        item = await insertCatalogItem(anon, plan.hit, post)
      }
      if (!item) {
        console.log(`  • ${label} — SKIPPED (catalog insert failed)`)
        summary.skippedNoCover.push(`${label} (catalog insert failed)`)
        continue
      }
    }

    try {
      await createPost(
        anon,
        auth.userId,
        post,
        item.id,
        item.image_url,
        item.outbound_url,
      )
      console.log(`  ✓ posted: ${label}`)
      summary.posted++
    } catch (err) {
      console.log(`  ! ${label} — ${(err as Error).message}`)
      summary.skippedNoCover.push(`${label} (${(err as Error).message})`)
    }
  }

  await anon.auth.signOut()

  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`DONE. ${summary.posted} posted · ${summary.skippedExisting} already-posted skipped · ${summary.skippedNoCover.length} skipped for no cover`)
  if (summary.skippedNoCover.length) {
    console.log('Skipped (no cover):')
    for (const s of summary.skippedNoCover) console.log(`  · ${s}`)
  }
  console.log(`Profile: https://notable-one-xi.vercel.app/profile/${persona.handle}`)
}

main().catch(err => {
  console.error('\nUnexpected error:')
  console.error(err)
  process.exit(1)
})
