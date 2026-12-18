// Shared helpers for scripts/bots/*.ts — kept deliberately small.
//
// None of these mutate the live site: it's all env loading, Supabase client
// construction, normalization, cover validation, and a tiny PNG encoder used
// to produce the persona's avatar square.

import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import zlib from 'node:zlib'

export const BOT_EMAIL_SUFFIX = '@bots.notable.test'

// ── Paths ────────────────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url)
const __dirname  = dirname(__filename)
export const REPO_ROOT    = resolve(__dirname, '..', '..')
export const ENV_PATH     = join(REPO_ROOT, '.env.local')
export const PERSONAS_DIR = join(__dirname, 'personas')

// ── Env loading (no external deps so the script works from a bare clone) ─────

type EnvMap = Record<string, string>

export function readEnvFile(path = ENV_PATH): EnvMap {
  const raw = readFileSync(path, 'utf8')
  const env: EnvMap = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    env[key] = val
  }
  return env
}

// Write `key=value` into .env.local without touching other keys. The value is
// single-quoted so special characters in the password never need escaping.
export function upsertEnvVar(key: string, value: string, path = ENV_PATH): void {
  const quoted = `'${value.replace(/'/g, "'\\''")}'`
  const line = `${key}=${quoted}`
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    writeFileSync(path, line + '\n', { mode: 0o600 })
    return
  }
  const lines = raw.split('\n')
  let replaced = false
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const existing = trimmed.slice(0, eq).trim()
    if (existing === key) {
      lines[i] = line
      replaced = true
      break
    }
  }
  if (!replaced) {
    if (raw.length > 0 && !raw.endsWith('\n')) lines.push('')
    lines.push(line)
  }
  writeFileSync(path, lines.join('\n'), { mode: 0o600 })
}

// ── Supabase clients ─────────────────────────────────────────────────────────

export function requireEnv(env: EnvMap, key: string): string {
  const v = env[key]
  if (!v) {
    console.error(`Missing ${key} in .env.local — see scripts/bots/README comments in create-persona.ts.`)
    process.exit(1)
  }
  return v
}

export function adminClient(env: EnvMap): SupabaseClient {
  return createClient(
    requireEnv(env, 'NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv(env, 'SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export function anonClient(env: EnvMap): SupabaseClient {
  return createClient(
    requireEnv(env, 'NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv(env, 'NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

// ── Normalization (mirrors src/lib/items.ts + migrate-items-database.sql) ────

export function normalizeTitle(title: string): string {
  return title
    .normalize('NFD')
    // Strip combining diacritical marks (U+0300–U+036F).
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// ── Cover validation (mirrors seed.mjs validateImage) ────────────────────────

export async function validateImage(url: string, timeoutMs = 8000): Promise<boolean> {
  if (!url) return false
  try {
    const controller = new AbortController()
    const t = setTimeout(() => controller.abort(), timeoutMs)
    const res = await fetch(url, { method: 'GET', signal: controller.signal, redirect: 'follow' })
    clearTimeout(t)
    if (!res.ok) return false
    const ct = res.headers.get('content-type') ?? ''
    if (!ct.startsWith('image/')) return false
    // Drain the body so the socket closes cleanly.
    await res.arrayBuffer()
    return true
  } catch {
    return false
  }
}

// ── Minimal solid-color PNG encoder ──────────────────────────────────────────
//
// 512×512, 8-bit RGB, one scanline filtered with filter 0 (None). This is
// smaller than pulling in `sharp` and keeps the bot script dependency-free.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

export function solidPng(size: number, hex: string): Buffer {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) throw new Error(`Bad hex color: ${hex}`)
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff

  // Raw scanlines: 1 filter byte + (size * 3 RGB bytes) per row.
  const rowBytes = 1 + size * 3
  const row = Buffer.alloc(rowBytes)
  row[0] = 0
  for (let x = 0; x < size; x++) {
    const o = 1 + x * 3
    row[o] = r; row[o + 1] = g; row[o + 2] = b
  }
  const raw = Buffer.alloc(rowBytes * size)
  for (let y = 0; y < size; y++) row.copy(raw, y * rowBytes)

  const idat = zlib.deflateSync(raw, { level: 9 })

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8]  = 8  // bit depth
  ihdr[9]  = 2  // color type: 2 = RGB
  ihdr[10] = 0  // compression
  ihdr[11] = 0  // filter
  ihdr[12] = 0  // interlace

  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ── Prompt ───────────────────────────────────────────────────────────────────

export async function prompt(question: string): Promise<string> {
  const readline = await import('node:readline/promises')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}
