// Notable — persona activity runner.
//
// Reads a batch file from scripts/bots/batches/ and performs each action as
// the named persona. Every write happens through a normal user session
// (anon client + signInWithPassword), so the same DB triggers fire for us
// as for any real signed-in user — follow notifications, heart
// notifications, comment notifications, etc.
//
// Supported actions:
//   { persona, action: "follow",          targetHandle }
//   { persona, action: "heart",           postId }
//   { persona, action: "comment",         postId, text }
//   { persona, action: "approve-follow",  requesterHandle }  // private personas
//
// Safety rails:
//   - Refuses any persona whose email isn't @bots.notable.test.
//   - Idempotent: a follow/heart/identical-comment that already exists is a
//     no-op with a "skipped" line in the report.
//   - Dry run first. Prints every action in plain English, shows the title
//     of each target post, then waits for a "yes" at the prompt.
//
// Run with:
//   npm run bots:act -- 2026-12-18-maya-first-hellos
//   npm run bots:act -- scripts/bots/batches/2026-12-18-maya-first-hellos.json

import { readFileSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  BOT_EMAIL_SUFFIX, PERSONAS_DIR, REPO_ROOT,
  readEnvFile, anonClient, prompt,
} from './_shared.ts'

// ── Types ────────────────────────────────────────────────────────────────────

type FollowAction        = { persona: string; action: 'follow';          targetHandle: string }
type HeartAction         = { persona: string; action: 'heart';           postId: string }
type CommentAction       = { persona: string; action: 'comment';         postId: string; text: string }
type ApproveFollowAction = { persona: string; action: 'approve-follow';  requesterHandle: string }
type Action = FollowAction | HeartAction | CommentAction | ApproveFollowAction

interface PersonaFile {
  name: string
  handle: string
  email: string
}

interface RecRow { id: string; title: string; category: string; user_id: string }
interface ProfileRow { id: string; handle: string | null; name: string | null; profile_private: boolean | null }

// ── Resolve the batch file path ──────────────────────────────────────────────

function resolveBatchPath(arg: string): string {
  if (arg.endsWith('.json') && isAbsolute(arg)) return arg
  if (arg.endsWith('.json')) return join(REPO_ROOT, arg)
  return join(REPO_ROOT, 'scripts', 'bots', 'batches', `${arg}.json`)
}

// ── Load + validate ──────────────────────────────────────────────────────────

function loadActions(path: string): Action[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { actions?: Action[] }
  if (!raw || !Array.isArray(raw.actions)) {
    throw new Error(`Batch file ${path} must contain { "actions": [ ... ] }`)
  }
  for (const [i, a] of raw.actions.entries()) {
    if (!a || typeof a !== 'object') throw new Error(`Action #${i + 1}: must be an object`)
    if (typeof a.persona !== 'string') throw new Error(`Action #${i + 1}: missing "persona"`)
    if (!['follow', 'heart', 'comment', 'approve-follow'].includes(a.action)) {
      throw new Error(`Action #${i + 1}: unsupported action "${(a as Action).action}"`)
    }
  }
  return raw.actions
}

function loadPersona(name: string): PersonaFile {
  const p = join(PERSONAS_DIR, `${name}.json`)
  if (!existsSync(p)) throw new Error(`Persona file not found: ${p}`)
  const persona = JSON.parse(readFileSync(p, 'utf8')) as PersonaFile
  if (!persona.email.endsWith(BOT_EMAIL_SUFFIX)) {
    throw new Error(`REFUSED: ${persona.email} does not end in ${BOT_EMAIL_SUFFIX} — only test personas may act.`)
  }
  return persona
}

function passwordFor(name: string, env: Record<string, string>): string {
  const key = `BOT_${name.toUpperCase()}_PASSWORD`
  const v = env[key]
  if (!v) throw new Error(`No ${key} in .env.local — run \`npm run bots:create -- ${name}\` first.`)
  return v
}

// ── Resolvers used by both dry run and execute ───────────────────────────────

async function profileByHandle(client: SupabaseClient, handle: string): Promise<ProfileRow | null> {
  const clean = handle.replace(/^@/, '')
  const { data, error } = await client
    .from('profiles')
    .select('id, handle, name, profile_private')
    .ilike('handle', clean)
    .maybeSingle()
  if (error) throw new Error(`profile lookup failed for @${clean}: ${error.message}`)
  return (data as ProfileRow | null) ?? null
}

async function recById(client: SupabaseClient, id: string): Promise<RecRow | null> {
  const { data, error } = await client
    .from('recommendations')
    .select('id, title, category, user_id')
    .eq('id', id)
    .maybeSingle()
  if (error) throw new Error(`rec lookup failed for ${id}: ${error.message}`)
  return (data as RecRow | null) ?? null
}

// ── Per-action planners ──────────────────────────────────────────────────────

type Plan =
  | { kind: 'follow';          targetId: string;    targetHandle: string;  wouldBePending: boolean; alreadyFollowing: boolean }
  | { kind: 'heart';           postId: string;      postTitle: string;     alreadyHearted: boolean; isOwnPost: boolean }
  | { kind: 'comment';         postId: string;      postTitle: string;     text: string; duplicate: boolean; isOwnPost: boolean }
  | { kind: 'approve-follow';  rowId: string;       requesterHandle: string; alreadyAccepted: boolean }
  | { kind: 'error';           message: string }

async function planFollow(bot: SupabaseClient, botUserId: string, a: FollowAction): Promise<Plan> {
  const target = await profileByHandle(bot, a.targetHandle)
  if (!target) return { kind: 'error', message: `No profile with handle @${a.targetHandle}` }
  if (target.id === botUserId) return { kind: 'error', message: `@${a.targetHandle} is the actor itself — refusing self-follow` }

  const { data: existing, error } = await bot
    .from('follows')
    .select('id, status')
    .eq('follower_id', botUserId)
    .eq('following_id', target.id)
    .maybeSingle()
  if (error) throw new Error(`follows lookup: ${error.message}`)

  return {
    kind: 'follow',
    targetId: target.id,
    targetHandle: target.handle ?? a.targetHandle,
    wouldBePending: !!target.profile_private,
    alreadyFollowing: !!existing,
  }
}

async function planHeart(bot: SupabaseClient, botUserId: string, a: HeartAction): Promise<Plan> {
  const rec = await recById(bot, a.postId)
  if (!rec) return { kind: 'error', message: `No post with id ${a.postId}` }
  if (rec.user_id === botUserId) return { kind: 'error', message: `Post ${a.postId} is the persona's own — refusing self-heart` }

  const { data: existing, error } = await bot
    .from('likes')
    .select('user_id')
    .eq('user_id', botUserId)
    .eq('recommendation_id', rec.id)
    .maybeSingle()
  if (error) throw new Error(`likes lookup: ${error.message}`)

  return { kind: 'heart', postId: rec.id, postTitle: rec.title, alreadyHearted: !!existing, isOwnPost: false }
}

async function planApproveFollow(bot: SupabaseClient, botUserId: string, a: ApproveFollowAction): Promise<Plan> {
  const requester = await profileByHandle(bot, a.requesterHandle)
  if (!requester) return { kind: 'error', message: `No profile with handle @${a.requesterHandle}` }
  if (requester.id === botUserId) return { kind: 'error', message: `@${a.requesterHandle} is the actor itself — refusing self-approve` }

  const { data: row, error } = await bot
    .from('follows')
    .select('id, status')
    .eq('follower_id', requester.id)
    .eq('following_id', botUserId)
    .maybeSingle()
  if (error) throw new Error(`follows lookup: ${error.message}`)
  if (!row) return { kind: 'error', message: `No pending follow from @${a.requesterHandle} to approve` }

  return {
    kind: 'approve-follow',
    rowId: row.id as string,
    requesterHandle: requester.handle ?? a.requesterHandle,
    alreadyAccepted: (row.status as string) === 'accepted',
  }
}

async function planComment(bot: SupabaseClient, botUserId: string, a: CommentAction): Promise<Plan> {
  if (!a.text || !a.text.trim()) return { kind: 'error', message: 'comment text is empty' }
  const rec = await recById(bot, a.postId)
  if (!rec) return { kind: 'error', message: `No post with id ${a.postId}` }

  // Identical-text duplicate guard — safe to re-run without piling comments on.
  const { data: existing, error } = await bot
    .from('comments')
    .select('id, text')
    .eq('user_id', botUserId)
    .eq('recommendation_id', rec.id)
  if (error) throw new Error(`comments lookup: ${error.message}`)
  const duplicate = (existing ?? []).some(c => (c.text as string).trim() === a.text.trim())

  return {
    kind: 'comment',
    postId: rec.id, postTitle: rec.title, text: a.text, duplicate,
    isOwnPost: rec.user_id === botUserId,
  }
}

// ── Executors ────────────────────────────────────────────────────────────────

type Result = { ok: true; note: string } | { ok: false; note: string }

async function doFollow(bot: SupabaseClient, botUserId: string, plan: Extract<Plan, { kind: 'follow' }>): Promise<Result> {
  if (plan.alreadyFollowing) return { ok: true, note: 'already following — skipped' }
  const row: Record<string, string> = { follower_id: botUserId, following_id: plan.targetId }
  if (plan.wouldBePending) row.status = 'pending'
  const { error } = await bot.from('follows').insert(row)
  if (error) return { ok: false, note: `follows insert: ${error.message}` }
  return { ok: true, note: plan.wouldBePending ? 'follow request sent (private profile)' : 'followed' }
}

async function doHeart(bot: SupabaseClient, botUserId: string, plan: Extract<Plan, { kind: 'heart' }>): Promise<Result> {
  if (plan.alreadyHearted) return { ok: true, note: 'already hearted — skipped' }
  const { error } = await bot.from('likes').insert({ user_id: botUserId, recommendation_id: plan.postId })
  if (error) return { ok: false, note: `likes insert: ${error.message}` }
  return { ok: true, note: 'hearted' }
}

async function doApproveFollow(bot: SupabaseClient, plan: Extract<Plan, { kind: 'approve-follow' }>): Promise<Result> {
  if (plan.alreadyAccepted) return { ok: true, note: 'follow already accepted — skipped' }
  const { error } = await bot
    .from('follows')
    .update({ status: 'accepted' })
    .eq('id', plan.rowId)
  if (error) return { ok: false, note: `follows update: ${error.message}` }
  return { ok: true, note: `approved @${plan.requesterHandle}'s follow request` }
}

async function doComment(bot: SupabaseClient, botUserId: string, plan: Extract<Plan, { kind: 'comment' }>): Promise<Result> {
  if (plan.duplicate) return { ok: true, note: 'identical comment already exists — skipped' }
  const { error } = await bot
    .from('comments')
    .insert({ user_id: botUserId, recommendation_id: plan.postId, text: plan.text })
  if (error) return { ok: false, note: `comments insert: ${error.message}` }
  return { ok: true, note: 'comment posted' }
}

// ── Per-persona runner ───────────────────────────────────────────────────────
//
// We sign in once per persona (not once per action) so the session cost is
// paid up front. The `bot` SupabaseClient returned here is already pointed at
// Maya's (or whoever's) session — subsequent inserts carry her auth.uid().

interface ActorSession {
  botUserId: string
  bot: SupabaseClient
}

async function sessionFor(env: Record<string, string>, personaName: string): Promise<ActorSession> {
  const persona = loadPersona(personaName)
  const password = passwordFor(personaName, env)
  const bot = anonClient(env)
  const { data, error } = await bot.auth.signInWithPassword({ email: persona.email, password })
  if (error || !data?.user) {
    throw new Error(`signInWithPassword failed for ${persona.email}: ${error?.message ?? 'no user'}`)
  }
  return { botUserId: data.user.id, bot }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const arg = process.argv[2]
  if (!arg) {
    console.error('Usage: npm run bots:act -- <batch-file-stem-or-path>')
    console.error('Example: npm run bots:act -- 2026-12-18-maya-first-hellos')
    process.exit(1)
  }

  const batchPath = resolveBatchPath(arg)
  if (!existsSync(batchPath)) {
    console.error(`Batch file not found: ${batchPath}`)
    process.exit(1)
  }

  let actions: Action[]
  try {
    actions = loadActions(batchPath)
  } catch (err) {
    console.error((err as Error).message)
    process.exit(1)
  }
  if (!actions.length) {
    console.log('Batch has no actions. Nothing to do.')
    return
  }

  const env = readEnvFile()

  // Open a session per unique persona up front — one sign-in per bot, not
  // per action. Every planner and executor below uses these sessions.
  const uniquePersonas = Array.from(new Set(actions.map(a => a.persona)))
  const sessions = new Map<string, ActorSession>()
  for (const name of uniquePersonas) {
    sessions.set(name, await sessionFor(env, name))
  }

  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`Notable — bots:act (DRY RUN)`)
  console.log(`  batch: ${batchPath}`)
  console.log('─────────────────────────────────────────────────────────')

  const plans: Array<{ action: Action; plan: Plan }> = []
  for (const [i, action] of actions.entries()) {
    const sess = sessions.get(action.persona)!
    const persona = loadPersona(action.persona)
    const label = `@${persona.handle}`
    let plan: Plan
    try {
      if (action.action === 'follow')                plan = await planFollow(sess.bot, sess.botUserId, action)
      else if (action.action === 'heart')            plan = await planHeart(sess.bot, sess.botUserId, action)
      else if (action.action === 'approve-follow')   plan = await planApproveFollow(sess.bot, sess.botUserId, action)
      else /* comment */                             plan = await planComment(sess.bot, sess.botUserId, action)
    } catch (err) {
      plan = { kind: 'error', message: (err as Error).message }
    }
    plans.push({ action, plan })

    const n = String(i + 1).padStart(2)
    if (plan.kind === 'error') {
      console.log(`  ${n}. ${label} → ${action.action}: ERROR — ${plan.message}`)
    } else if (plan.kind === 'follow') {
      const verb = plan.wouldBePending ? 'request to follow' : 'follow'
      const note = plan.alreadyFollowing ? ' (already following — will skip)' : ''
      console.log(`  ${n}. ${label} will ${verb} @${plan.targetHandle}${note}`)
    } else if (plan.kind === 'heart') {
      const note = plan.alreadyHearted ? ' (already hearted — will skip)' : ''
      console.log(`  ${n}. ${label} will heart "${plan.postTitle}"${note}`)
    } else if (plan.kind === 'approve-follow') {
      const note = plan.alreadyAccepted ? ' (already accepted — will skip)' : ''
      console.log(`  ${n}. ${label} will approve @${plan.requesterHandle}'s follow request${note}`)
    } else {
      const note = plan.duplicate ? ' (identical comment already exists — will skip)' : ''
      const own  = plan.isOwnPost ? ' (own post — allowed)' : ''
      console.log(`  ${n}. ${label} will comment on "${plan.postTitle}"${own}${note}`)
      console.log(`      text: ${plan.text}`)
    }
  }

  const anyErrors = plans.some(p => p.plan.kind === 'error')
  if (anyErrors) {
    console.log('\nOne or more actions errored out above. Fix the batch and re-run.')
    for (const s of sessions.values()) await s.bot.auth.signOut()
    process.exit(1)
  }

  console.log('')
  const ans = (await prompt('Go ahead? [yes/no] ')).toLowerCase()
  if (ans !== 'y' && ans !== 'yes') {
    console.log('Aborted. Nothing was changed.')
    for (const s of sessions.values()) await s.bot.auth.signOut()
    return
  }

  console.log('\nExecuting…')
  const report = { done: [] as string[], skipped: [] as string[], failed: [] as string[] }
  for (const [i, { action, plan }] of plans.entries()) {
    const sess = sessions.get(action.persona)!
    const persona = loadPersona(action.persona)
    const label = `@${persona.handle}`
    const n = String(i + 1).padStart(2)

    let result: Result
    if (plan.kind === 'error') {
      result = { ok: false, note: plan.message }
    } else if (plan.kind === 'follow') {
      result = await doFollow(sess.bot, sess.botUserId, plan)
    } else if (plan.kind === 'heart') {
      result = await doHeart(sess.bot, sess.botUserId, plan)
    } else if (plan.kind === 'approve-follow') {
      result = await doApproveFollow(sess.bot, plan)
    } else {
      result = await doComment(sess.bot, sess.botUserId, plan)
    }

    const summary = `${label} · ${action.action}: ${result.note}`
    if (!result.ok) { console.log(`  ${n}. ! ${summary}`); report.failed.push(summary); continue }
    if (result.note.endsWith('skipped')) { console.log(`  ${n}. · ${summary}`); report.skipped.push(summary); continue }
    console.log(`  ${n}. ✓ ${summary}`); report.done.push(summary)
  }

  for (const s of sessions.values()) await s.bot.auth.signOut()

  console.log('\n─────────────────────────────────────────────────────────')
  console.log(`DONE. ${report.done.length} performed · ${report.skipped.length} skipped · ${report.failed.length} failed`)
  console.log('─────────────────────────────────────────────────────────')
  if (report.skipped.length) {
    console.log('Skipped:')
    for (const s of report.skipped) console.log(`  · ${s}`)
  }
  if (report.failed.length) {
    console.log('Failed:')
    for (const s of report.failed) console.log(`  · ${s}`)
    process.exit(1)
  }
}

main().catch(err => {
  console.error('\nUnexpected error:')
  console.error(err)
  process.exit(1)
})
