// Notable — test-persona creator.
//
// Reads one or more persona definitions from scripts/bots/personas/<name>.json,
// then for each:
//   1. Creates (or reuses) the login account via the Supabase Admin API.
//   2. Upserts the public profile (name, handle, bio, profile_private,
//      is_onboarded = true).
//   3. Generates a 512×512 solid-color PNG and uploads it to the avatars bucket.
//   4. Signs in AS the persona (anon client + password) and posts each
//      recommendation, exactly as the ➕ flow does from the browser.
//
// Safety rails:
//   - Refuses any persona whose email isn't @bots.notable.test.
//   - Dry run first: prints a per-post plan for every persona and waits for
//     ONE confirmation before touching anything.
//   - Idempotent: reusing an existing auth user / profile / avatar / post
//     is always a no-op.
//
// Run with:
//   npm run bots:create -- maya
//   npm run bots:create -- daniel priya oliver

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

type Category = 'books' | 'movies' | 'music' | 'podcasts' | 'restaurants'

// Loose union — each category uses a different subset of these optionals.
// Enforced at runtime in planPost / fetchExternal rather than via TS discriminants.
interface PostSpec {
  category: Category
  title: string
  words: string
  creator?: string   // books, music, podcasts, and movies when a director is named
  year?: number      // movies (helps disambiguate titles that repeat)
  type?: 'tv'        // movies with type='tv' hit the TMDB TV endpoint, not movie
  location?: string  // restaurants — "Soho, London" etc.
  website?: string   // restaurants — the restaurant's OFFICIAL site URL
  coverUrl?: string  // restaurants — pin a specific cover; skips the auto-scrape
}

interface Persona {
  name: string
  handle: string
  email: string
  bio: string
  avatarColor: string
  private?: boolean  // sets profiles.profile_private; omit for public personas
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
  // Restaurants don't live in the shared `items` catalog — PostModal.handlePost
  // skips createOrMatchItem for the restaurants category and writes the
  // recommendation with item_id=null. Mirror that here.
  if (post.category === 'restaurants') return null

  const norm = normalizeTitle(post.title)
  const { data, error } = await admin
    .from('items')
    .select('id, title, author_or_creator, image_url, outbound_url, external_id, external_source')
    .eq('category', post.category)
    .eq('normalized_title', norm)
    .limit(10)
  if (error || !data?.length) return null

  const wanted = normalizeTitle(post.creator ?? '')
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
  const query = `${post.title} ${post.creator ?? ''}`.trim()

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
    const mediaType: 'movie' | 'tv' = post.type === 'tv' ? 'tv' : 'movie'
    return fetchTmdb(post.title, post.creator ?? '', mediaType, tmdbKey)
  }
  // Restaurants have their own non-catalog path — planPost calls fetchRestaurant
  // directly so we don't end up here.
  return null
}

async function fetchOpenLibrary(query: string, post: PostSpec): Promise<ExternalHit | null> {
  // Hyphens/apostrophes in author names (e.g. "Moreno-Garcia") sometimes zero
  // out an OpenLibrary search when combined with the title. Try the compound
  // query first, then fall back to title-only and let scoreBook pick the
  // right author.
  const attempts = [query, post.title]
  let docs: Array<Record<string, unknown>> = []
  const wantedAuthor = normalizeTitle(post.creator ?? '')
  const wantedTitle  = normalizeTitle(post.title)
  try {
    for (const q of attempts) {
      const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=5&fields=key,title,author_name,cover_i,first_publish_year&language=eng`
      const res = await fetch(url)
      if (!res.ok) continue
      const json = await res.json() as { docs?: Array<Record<string, unknown>> }
      docs = (json.docs ?? [])
        .filter(d => d.cover_i != null)
        .sort((a, b) => scoreBook(b, wantedTitle, wantedAuthor) - scoreBook(a, wantedTitle, wantedAuthor))
      if (docs.length) break
    }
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

async function fetchTmdb(title: string, creator: string, mediaType: 'movie' | 'tv', apiKey: string): Promise<ExternalHit | null> {
  try {
    const url = `https://api.themoviedb.org/3/search/${mediaType}?query=${encodeURIComponent(title)}&page=1&language=en-US`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } })
    if (!res.ok) return null
    const json = await res.json() as { results?: Array<Record<string, unknown>> }
    const withPoster = (json.results ?? []).filter(r => r.poster_path)
    if (!withPoster.length) return null
    const hit = withPoster[0] // TMDB's relevance ranking is reliable for a simple title query.
    const id = String(hit.id)
    const rawDate = String((mediaType === 'tv' ? hit.first_air_date : hit.release_date) ?? '')
    const year = rawDate ? (parseInt(rawDate.slice(0, 4), 10) || null) : null
    const hitTitle = (mediaType === 'tv' ? hit.name : hit.title) as string | undefined
    return {
      externalId: `${mediaType}-${id}`,
      externalSource: 'tmdb',
      outbound_partner: 'tmdb',
      title: hitTitle ?? title,
      creator: creator || null,
      year,
      image: `https://image.tmdb.org/t/p/w500${hit.poster_path}`,
      outboundUrl: `https://www.themoviedb.org/${mediaType}/${id}`,
    }
  } catch { return null }
}

// ── Restaurant: website link → og:title + og:image ───────────────────────────
//
// Mirrors the generic path in src/app/api/search/extract-url/route.ts: fetch
// the restaurant's OFFICIAL website with browser headers, pull og:image and
// og:title out of the HTML. The returned shape doesn't carry a usable item-id
// (restaurants aren't in the items catalog), so planPost uses a dedicated
// 'use-restaurant' plan rather than threading this through insertCatalogItem.

interface RestaurantHit {
  title: string                         // from og:title / <title>; only used for the dry-run report
  image: string | null                  // best image we found; null = "no image at all on the site"
  imageSource: 'photo' | 'logo'         // what kind of image we settled on (for the dry-run report)
  website: string                       // the URL we fetched — stored as recommendations.external_url
}

const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'max-age=0',
  'Connection': 'keep-alive',
}

const AGGREGATOR_HOSTS = [
  'yelp.com', 'tripadvisor.', 'google.com', 'maps.google.', 'opentable.com',
  'resy.com', 'instagram.com', 'facebook.com', 'twitter.com', 'x.com',
  'nytimes.com', 'eater.com', 'timeout.com', 'theinfatuation.com',
]

// Reject og:image URLs that are clearly brand assets (favicons, logos, social
// share badges) rather than a usable restaurant photo. Covers a looser pattern
// than extract-url/route.ts's GENERIC_LOGO_FILENAMES, which only catches an
// exact filename match — here we match the word "logo" or "favicon" anywhere
// in the path so hits like "SB+LOGO_web.jpg" and "favicon_NzM0Nz.png" are
// treated as "no decent cover" and the post is skipped.
const BRAND_ASSET_RE = /(?:favicon|logo|logomark|brand-?asset|site-?brand|share-?default|default-?share|placeholder)/i
function looksLikeBrandAsset(imageUrl: string): boolean {
  return BRAND_ASSET_RE.test(imageUrl)
}

function getMeta(html: string, property: string): string | null {
  const pats = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']*?)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*?)["'][^>]+(?:property|name)=["']${property}["']`, 'i'),
  ]
  for (const p of pats) {
    const m = html.match(p)
    if (m?.[1]) return m[1].trim()
  }
  return null
}

function absoluteUrl(maybe: string, base: string): string {
  if (maybe.startsWith('//')) return `https:${maybe}`
  if (/^https?:\/\//i.test(maybe)) return maybe
  try { return new URL(maybe, base).toString() } catch { return maybe }
}

// Scrape every image reference out of some HTML: <img src>, <img srcset>,
// and inline CSS background-image: url(...). Returns absolute URLs,
// de-duplicated, order preserved.
function collectImageCandidates(html: string, baseUrl: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    if (!raw) return
    const url = absoluteUrl(raw.trim(), baseUrl)
    if (!/^https?:\/\//i.test(url)) return
    if (seen.has(url)) return
    seen.add(url)
    out.push(url)
  }

  for (const m of html.matchAll(/<img\b[^>]+\bsrc=["']([^"']+)["']/gi)) push(m[1])
  for (const m of html.matchAll(/<img\b[^>]+\bsrcset=["']([^"']+)["']/gi)) {
    // srcset: "url 1x, url 2x" → grab the first candidate URL.
    const first = m[1].split(',')[0]?.trim().split(/\s+/)[0]
    if (first) push(first)
  }
  for (const m of html.matchAll(/background-image\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    push(m[1])
  }
  // Also pull from <link rel="image_src"> and <meta itemprop="image">
  for (const m of html.matchAll(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/gi)) push(m[1])
  for (const m of html.matchAll(/<meta[^>]+itemprop=["']image["'][^>]+content=["']([^"']+)["']/gi)) push(m[1])

  return out
}

// Filename-level filter: skip the obvious brand-asset / UI-chrome / tracking
// images before we burn HEAD requests on them.
const CANDIDATE_REJECT_RE = new RegExp(
  '(?:' +
    'favicon|logo|logomark|wordmark|brandmark|site-?brand|site-?logo|brand-?logo|' +
    'icon(?:s)?-|sprite|placeholder|share-?default|default-?share|' +
    'tracking|pixel|spacer|blank\\.gif|1x1|' +
    // Screenshot filenames are almost always wordmarks/menus people uploaded
    // as PNGs — rule them out so a real photo wins when there is one.
    'screen[-_+ ]?shot|screenshot' +
  ')',
  'i'
)
// SVG icons are almost never photos — skip them outright.
const SVG_EXT_RE = /\.svg(?:$|[?#])/i

async function imageMetadata(url: string, timeoutMs = 6000): Promise<{ bytes: number | null; isImage: boolean } | null> {
  try {
    const controller = new AbortController()
    const t = setTimeout(() => controller.abort(), timeoutMs)
    // Some CDNs 405 on HEAD; fall back to a tiny GET if HEAD fails.
    let res = await fetch(url, { method: 'HEAD', signal: controller.signal, redirect: 'follow' })
    if (!res.ok || res.status === 405) {
      res = await fetch(url, { method: 'GET', signal: controller.signal, redirect: 'follow' })
    }
    clearTimeout(t)
    if (!res.ok) return null
    const ct = res.headers.get('content-type') ?? ''
    const cl = res.headers.get('content-length')
    const bytes = cl ? parseInt(cl, 10) || null : null
    // Drain body to free the socket when we had to GET.
    try { await res.arrayBuffer() } catch { /* ignore */ }
    return { bytes, isImage: ct.startsWith('image/') }
  } catch { return null }
}

// Walk through candidate images and return the LARGEST one that looks like a
// real photo: image/* content-type, filename doesn't match the brand-asset
// regex, and size is >= 80 KB. 80 KB is a soft floor — logos and line-art
// marks tend to be under 60 KB even on retina-sized exports; a food/room
// photo is typically 150 KB+. We score by size rather than returning the
// first match because wordmark PNGs and real photos can coexist on the same
// page in arbitrary order, and we want the real photo to win.
async function pickPhotoCandidate(candidates: string[]): Promise<string | null> {
  const PHOTO_MIN_BYTES = 80_000
  const MAX_TO_CHECK = 25
  const TREAT_UNKNOWN_AS_BYTES = 120_000  // when server omits content-length, don't rank these above a known 300KB JPEG

  let best: { url: string; bytes: number } | null = null
  let checked = 0
  for (const url of candidates) {
    if (checked >= MAX_TO_CHECK) break
    if (SVG_EXT_RE.test(url)) continue
    if (CANDIDATE_REJECT_RE.test(url)) continue
    if (looksLikeBrandAsset(url)) continue
    checked++
    const meta = await imageMetadata(url)
    if (!meta || !meta.isImage) continue
    const bytes = meta.bytes ?? TREAT_UNKNOWN_AS_BYTES
    if (bytes < PHOTO_MIN_BYTES) continue
    if (!best || bytes > best.bytes) best = { url, bytes }
  }
  return best?.url ?? null
}

// Scan anchor hrefs for in-site paths that typically have photos (menu, food,
// gallery, about, press, locations, etc.). Keeps only same-origin URLs and
// de-dupes. Order prioritises the paths most likely to carry real food photos.
function findInterestingSubpages(html: string, baseUrl: string): string[] {
  const base = new URL(baseUrl)
  const wanted = ['menu', 'food', 'drink', 'gallery', 'photos', 'about', 'press', 'location', 'visit', 'home']
  const score = (path: string) => {
    const lower = path.toLowerCase()
    for (let i = 0; i < wanted.length; i++) {
      if (lower.includes(wanted[i])) return wanted.length - i
    }
    return 0
  }

  const found = new Map<string, number>()
  for (const m of html.matchAll(/<a\b[^>]+href=["']([^"']+)["']/gi)) {
    let abs: URL
    try { abs = new URL(m[1], base) } catch { continue }
    if (abs.hostname !== base.hostname) continue
    if (abs.pathname === '/' || abs.pathname === base.pathname) continue
    const s = score(abs.pathname)
    if (s === 0) continue
    const url = `${abs.origin}${abs.pathname}`
    if (!found.has(url) || (found.get(url) ?? 0) < s) found.set(url, s)
  }

  return [...found.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([url]) => url)
    .slice(0, 4)  // 1 homepage + 4 subpages is enough — don't crawl the whole site
}

async function fetchRestaurant(post: PostSpec): Promise<RestaurantHit | { error: string }> {
  const website = post.website?.trim()
  if (!website) {
    return { error: 'no "website" set on the persona post' }
  }
  try {
    const parsed = new URL(website)
    const host = parsed.hostname.toLowerCase()
    if (AGGREGATOR_HOSTS.some(a => host.includes(a))) {
      return { error: `website is an aggregator (${host}), not the restaurant's own site` }
    }
  } catch {
    return { error: 'website is not a valid URL' }
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    const res = await fetch(website, {
      signal: controller.signal,
      redirect: 'follow',
      headers: BROWSER_HEADERS,
    })
    clearTimeout(timeout)
    if (!res.ok) return { error: `website returned HTTP ${res.status}` }
    const html = await res.text()
    const finalUrl = res.url || website

    const ogTitle = getMeta(html, 'og:title')
      ?? html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim()
      ?? post.title

    // Step 0: explicit cover override on the persona post — skip the scan and
    // use this URL directly. Useful when we want to force the logo for a
    // site whose real photos look worse than its brand mark.
    if (post.coverUrl) {
      return { title: ogTitle, image: post.coverUrl, imageSource: 'logo', website }
    }

    // Step 1: scan the homepage for a real photo (ignores logos/icons).
    const candidates = collectImageCandidates(html, finalUrl)
    const photo = await pickPhotoCandidate(candidates)
    if (photo) {
      return { title: ogTitle, image: photo, imageSource: 'photo', website }
    }

    // Step 2: common interior pages ("/menu", "/food", "/gallery", "/about")
    // often have real photos when the homepage is a brand-only splash. Follow
    // internal links to those paths — one hop, no further recursion.
    const subpages = findInterestingSubpages(html, finalUrl)
    for (const sub of subpages) {
      try {
        const subCtrl = new AbortController()
        const subTimeout = setTimeout(() => subCtrl.abort(), 8_000)
        const subRes = await fetch(sub, { signal: subCtrl.signal, redirect: 'follow', headers: BROWSER_HEADERS })
        clearTimeout(subTimeout)
        if (!subRes.ok) continue
        const subHtml = await subRes.text()
        const subPhoto = await pickPhotoCandidate(collectImageCandidates(subHtml, subRes.url || sub))
        if (subPhoto) {
          return { title: ogTitle, image: subPhoto, imageSource: 'photo', website }
        }
      } catch { /* try next */ }
    }

    // Step 3: fall back to og:image, even if it looks like a logo. A real user
    // pasting the link into Notable would get this; we want parity.
    const ogImage = getMeta(html, 'og:image')
    if (ogImage) {
      return { title: ogTitle, image: absoluteUrl(ogImage, finalUrl), imageSource: 'logo', website }
    }

    // Step 4: no og:image and no scrapable photo — truly no image on the site.
    return { title: ogTitle, image: null, imageSource: 'logo', website }
  } catch (err) {
    return { error: `couldn't fetch website: ${(err as Error).message}` }
  }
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
  | { kind: 'use-restaurant'; hit: RestaurantHit }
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

  // Restaurants don't go through the catalog — go straight to the website link.
  if (post.category === 'restaurants') {
    const result = await fetchRestaurant(post)
    if ('error' in result) return { kind: 'skip-no-cover', reason: result.error }
    if (!result.image) {
      return { kind: 'skip-no-cover', reason: `no image at all on their site (${result.website})` }
    }
    const good = await validateImage(result.image)
    if (!good) return { kind: 'skip-no-cover', reason: `image did not validate (${result.image})` }
    return { kind: 'use-restaurant', hit: result }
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
    name:            persona.name,
    handle:          persona.handle,
    bio:             persona.bio,
    is_onboarded:    true,
    email:           persona.email,
    // Set every time so flipping `"private": true/false` in the persona file
    // and re-running update-in-place actually changes the live profile.
    profile_private: persona.private === true,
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
  itemId: string | null,
  imageUrl: string | null,
  externalUrl: string | null,
): Promise<void> {
  const { error } = await bot.from('recommendations').insert({
    user_id:      userId,
    category:     post.category,
    title:        post.title,
    // Match PostModal.handlePost: an empty description is stored as NULL, not "".
    description:  post.words && post.words.length > 0 ? post.words : null,
    image_url:    imageUrl,
    external_url: externalUrl,
    item_id:      itemId,
  })
  if (error) throw new Error(`recommendations insert failed ("${post.title}"): ${error.message}`)
}

// ── Per-persona work units ───────────────────────────────────────────────────
//
// `prepare` runs the read-only dry-run for one persona (auth-user lookup +
// planPost for every post). `execute` consumes the Prepared result and
// performs the actual writes. The main loop below calls `prepare` for every
// persona named on the CLI, prints a combined plan, waits for ONE
// confirmation, then calls `execute` for each.

interface Prepared {
  arg: string                          // slug from the CLI — used for the password env key
  persona: Persona
  existing: { id: string } | null      // null if the auth user is brand new
  plans: Plan[]
  passwordEnvKey: string
}

function labelForPost(post: PostSpec): string {
  // Right-hand side varies by category — show what best identifies the item.
  if (post.category === 'restaurants') return post.location ?? ''
  if (post.creator)                    return post.creator
  if (post.year)                       return `(${post.year})`
  return ''
}

function printPrivacyNotes() {
  console.log('\nWhat "private profile" means on Notable today (no code changes made):')
  console.log('  · Posts: visible only to the owner and to accepted followers.')
  console.log('    Everyone else sees only name, avatar and bio on the profile.')
  console.log('  · Discovery feed (the ranked tab on each category page):')
  console.log('    private authors are excluded unless the viewer follows them.')
  console.log('  · Following feed: shows only posts from followings whose follow is')
  console.log('    "accepted" — a pending follow sees nothing.')
  console.log('  · Following a private profile sends a REQUEST. The follow row is')
  console.log('    inserted with status="pending" and stays there until the owner')
  console.log('    updates it to status="accepted" from their own session.')
  console.log('  · People search still returns private profiles (so they can be')
  console.log('    discovered and requested), but their posts never appear in the')
  console.log('    rec-search results for non-followers.')
  console.log('  · Email digest: there is no digest-sending code in the repo right')
  console.log('    now — the "Email digest" toggle sets a preference but nothing')
  console.log('    is currently mailing posts, so privacy has no effect on email.')
}

async function prepare(
  admin: SupabaseClient,
  anon: SupabaseClient,
  env: Record<string, string>,
  arg: string,
): Promise<Prepared> {
  const personaPath = join(PERSONAS_DIR, `${arg}.json`)
  let persona: Persona
  try {
    persona = JSON.parse(readFileSync(personaPath, 'utf8')) as Persona
  } catch (err) {
    throw new Error(`Could not read persona file at ${personaPath}: ${(err as Error).message}`)
  }

  if (!persona.email.endsWith(BOT_EMAIL_SUFFIX)) {
    throw new Error(
      `REFUSED: ${persona.email} does not end in ${BOT_EMAIL_SUFFIX}. ` +
      `Test personas MUST use this suffix so the cleanup script can identify them.`
    )
  }

  const passwordEnvKey = `BOT_${arg.toUpperCase()}_PASSWORD`

  // ── Dry-run header ────────────────────────────────────────────────────────

  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`Notable — create-persona (DRY RUN) — ${arg}`)
  console.log('─────────────────────────────────────────────────────────')

  const existing = await findAuthUser(admin, persona.email)
  const visibility = persona.private === true ? 'PRIVATE' : 'public'
  console.log(`\nAccount:  ${persona.email}`)
  console.log(`          ${existing ? 'already exists — will reuse' : 'will be created fresh'}`)
  console.log(`          Profile: @${persona.handle} · ${persona.name} · ${visibility}`)
  console.log(`          Avatar:  solid ${persona.avatarColor} 512×512 PNG`)

  if (persona.private === true) {
    printPrivacyNotes()
  }

  console.log(`\nPosts (${persona.posts.length}):`)

  const plans: Plan[] = []
  for (const [i, post] of persona.posts.entries()) {
    const right = labelForPost(post)
    process.stdout.write(`  ${String(i + 1).padStart(2)}. [${post.category}] ${post.title}${right ? ` — ${right}` : ''} … `)
    const plan = await planPost(admin, anon, existing?.id ?? null, post, env.TMDB_API_KEY)
    plans.push(plan)
    switch (plan.kind) {
      case 'skip-existing-post':
        console.log('already posted — skip')
        break
      case 'reuse-catalog':
        console.log(`existing catalog item (${plan.item.id.slice(0, 8)})`)
        break
      case 'new-catalog':
        console.log(`new item — cover: ${plan.hit.image}`)
        break
      case 'use-restaurant': {
        const kindLabel = plan.hit.imageSource === 'photo' ? 'photo from their site' : 'logo (no photo found on their site)'
        console.log(`new item — ${kindLabel} · website: ${plan.hit.website}`)
        console.log(`      cover: ${plan.hit.image}`)
        break
      }
      case 'skip-no-cover':
        console.log(`SKIP (${plan.reason})`)
        break
    }
  }

  return { arg, persona, existing, plans, passwordEnvKey }
}

async function execute(
  admin: SupabaseClient,
  anon: SupabaseClient,
  env: Record<string, string>,
  p: Prepared,
) {
  const { arg, persona, plans, passwordEnvKey } = p
  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`Executing — ${arg}`)
  console.log('─────────────────────────────────────────────────────────')

  const auth = await ensureAuthUser(admin, env, persona, passwordEnvKey)
  console.log(`  ✓ auth user ${auth.created ? 'created' : 'reused'} (${auth.userId.slice(0, 8)})`)
  if (auth.created) console.log(`  ✓ password saved to .env.local as ${passwordEnvKey}`)

  await upsertProfile(admin, auth.userId, persona)
  console.log(`  ✓ profile upserted (is_onboarded=true, profile_private=${persona.private === true})`)

  await ensureAvatar(admin, auth.userId, persona.avatarColor)
  console.log('  ✓ avatar uploaded')

  // Switch to the persona's own session for every content write.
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

    try {
      if (plan.kind === 'use-restaurant') {
        // Restaurants: no items-table row, just a plain recommendation.
        // Matches PostModal.handlePost's "category !== 'restaurants'" branch.
        await createPost(anon, auth.userId, post, null, plan.hit.image, plan.hit.website)
      } else {
        let item: CatalogItem | null
        if (plan.kind === 'reuse-catalog') {
          item = plan.item
        } else {
          // Re-check the catalog one more time inside the persona's session,
          // in case an identical item was added between planning and now.
          item = await findCatalogItem(anon, post)
          if (!item) item = await insertCatalogItem(anon, plan.hit, post)
          if (!item) {
            console.log(`  • ${label} — SKIPPED (catalog insert failed)`)
            summary.skippedNoCover.push(`${label} (catalog insert failed)`)
            continue
          }
        }
        await createPost(anon, auth.userId, post, item.id, item.image_url, item.outbound_url)
      }
      console.log(`  ✓ posted: ${label}`)
      summary.posted++
    } catch (err) {
      console.log(`  ! ${label} — ${(err as Error).message}`)
      summary.skippedNoCover.push(`${label} (${(err as Error).message})`)
    }
  }

  await anon.auth.signOut()

  console.log(`\n  ${summary.posted} posted · ${summary.skippedExisting} already-posted skipped · ${summary.skippedNoCover.length} skipped for no cover`)
  if (summary.skippedNoCover.length) {
    console.log('  Skipped:')
    for (const s of summary.skippedNoCover) console.log(`    · ${s}`)
  }
  console.log(`  Profile: https://notable-one-xi.vercel.app/profile/${persona.handle}`)
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2).filter(a => !a.startsWith('-'))
  if (!args.length) {
    console.error('Usage: npm run bots:create -- <persona-name> [<persona-name> …]')
    console.error('Examples:')
    console.error('  npm run bots:create -- maya')
    console.error('  npm run bots:create -- daniel priya oliver')
    process.exit(1)
  }

  const env = readEnvFile()
  const admin = adminClient(env)
  const anon  = anonClient(env)

  const prepared: Prepared[] = []
  for (const arg of args) {
    prepared.push(await prepare(admin, anon, env, arg))
  }

  console.log('\nReady to run the actions above for all personas listed.')
  const ans = (await prompt('Go ahead? [yes/no] ')).toLowerCase()
  if (ans !== 'y' && ans !== 'yes') {
    console.log('Aborted. Nothing was changed.')
    return
  }

  for (const p of prepared) {
    await execute(admin, anon, env, p)
  }

  console.log('\n─────────────────────────────────────────────────────────')
  console.log('ALL DONE.')
  console.log('─────────────────────────────────────────────────────────')
}

main().catch(err => {
  console.error('\nUnexpected error:')
  console.error(err)
  process.exit(1)
})
