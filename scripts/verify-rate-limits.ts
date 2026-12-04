/**
 * Every rate limiter, driven to its limit in every scenario (2026-12-04).
 *
 *   DOTENV_CONFIG_PATH=.env.e2e npx tsx -r dotenv/config scripts/verify-rate-limits.ts
 *
 * Mounts each limiter on a small local server (x-user = signed-in account,
 * x-real-ip = network address, x-status = the reply the route gives) and checks:
 *   - exactly `max` requests pass, the next one is refused with the app's 429
 *     shape (status 'error', message, code RATE_LIMITED, retryAfter) and the
 *     RateLimit-Limit header;
 *   - who is counted together: the same account from another address is still
 *     refused, another account / address / email / link / passkey / browser is not;
 *   - failures-only limiters ignore successful requests;
 *   - shared limiters keep their count on a second server (a restart or a second
 *     instance), in-memory ones start again there;
 *   - with the database unreachable, a shared limiter still limits (per server).
 *
 * The shared ones write to rate_limit_counters, so this refuses to run against
 * the production database (the DATABASE_URL in .env).
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import dotenv from 'dotenv'
import express, { type RequestHandler } from 'express'

const PROD_DB = fs.existsSync('.env') ? dotenv.parse(fs.readFileSync('.env')).DATABASE_URL : undefined
const mode = process.argv[2] ?? 'main'
if (mode !== 'dbdown' && (!process.env.DATABASE_URL || process.env.DATABASE_URL === PROD_DB)) {
  console.error('Refusing: DATABASE_URL is production (or unset). Run with DOTENV_CONFIG_PATH=.env.e2e.')
  process.exit(1)
}

const L = await import('../src/middlewares/rateLimit.middleware.js')
const { makeGrant } = await import('../src/lib/file-links.js')

// ── a local server with every limiter on its own path ────────────────────────
const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  const u = req.get('x-user')
  if (u) (req as any).user = { sub: u }
  next()
})
const limiters: Record<string, RequestHandler> = {
  global: L.globalLimiter, authenticated: L.authenticatedLimiter, admin: L.adminLimiter,
  session: L.sessionLimiter, files: L.filesLimiter, tracking: L.trackingLimiter,
  emergency: L.emergencyLimiter, stepUp: L.stepUpLimiter, auth: L.authLimiter,
  failedSignInIp: L.failedSignInIpLimiter, authStatus: L.authStatusLimiter,
  passwordReset: L.passwordResetLimiter, resetRequestIp: L.resetRequestIpLimiter,
  passkeyEnroll: L.passkeyEnrollLimiter, passkeyOptions: L.passkeyOptionsLimiter,
  passkeyAuth: L.passkeyAuthLimiter, contactForm: L.contactFormLimiter,
  assistant: L.assistantLimiter, publicAssistant: L.publicAssistantLimiter,
  publicAssistantIp: L.publicAssistantIpLimiter,
  messagingRead: L.messagingReadLimiter, messagingSend: L.messagingSendLimiter,
}
for (const [name, lim] of Object.entries(limiters)) {
  app.all(`/t/${name}`, lim, (req, res) => { res.status(Number(req.get('x-status') ?? 200)).json({ ok: true }) })
}
const server = app.listen(0)
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

interface Call { ip?: string; user?: string; status?: number; body?: Record<string, unknown>; query?: string }
async function hit(name: string, c: Call): Promise<{ status: number; body: any; limit: string | null }> {
  const res = await fetch(`${base}/t/${name}${c.query ?? ''}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-real-ip': c.ip ?? '10.0.0.1',
      ...(c.user ? { 'x-user': c.user } : {}),
      ...(c.status ? { 'x-status': String(c.status) } : {}),
    },
    body: JSON.stringify(c.body ?? {}),
  })
  return { status: res.status, body: await res.json().catch(() => null), limit: res.headers.get('ratelimit-limit') }
}
async function many(name: string, c: Call, n: number): Promise<number> {
  let passed = 0
  for (let i = 0; i < n; i += 25) {
    const batch = await Promise.all(Array.from({ length: Math.min(25, n - i) }, () => hit(name, c)))
    passed += batch.filter((r) => r.status !== 429).length
  }
  return passed
}

let failures = 0
function check(ok: boolean, label: string): void {
  if (!ok) failures++
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}`)
}
const rnd = () => randomUUID().slice(0, 8)
const ip  = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`

/** Exactly `max` pass, the next is a proper 429; `same` is still refused; `other` is not. */
async function limitScenario(name: string, max: number, a: Call, same: Call[], other: Call[]): Promise<void> {
  console.log(`${name} (${max})`)
  const passed = await many(name, a, max)
  check(passed === max, `${max} requests pass (passed ${passed})`)
  const over = await hit(name, a)
  check(over.status === 429, `request ${max + 1} is refused (got ${over.status})`)
  check(over.body?.status === 'error' && typeof over.body?.message === 'string' && over.body?.code === 'RATE_LIMITED'
    && typeof over.body?.retryAfter === 'number' && over.body.retryAfter > 0, '429 body: status, message, code, retryAfter')
  check(over.limit === String(max), `RateLimit-Limit header is ${max} (got ${over.limit})`)
  for (const s of same)  check((await hit(name, s)).status === 429, `still refused for the same key: ${JSON.stringify(s)}`)
  for (const o of other) check((await hit(name, o)).status !== 429, `not refused for a different key: ${JSON.stringify(o)}`)
}

/**
 * Failures-only: successes never count, failures do. The successes go one after
 * another, as a person's do: the library counts a request when it starts and
 * takes a success off only after the reply, so a burst of more than `max` at
 * the same instant is refused (accepted: no person sends that).
 */
async function failuresOnly(name: string, max: number, a: Call): Promise<void> {
  console.log(`${name} (${max}, failures only)`)
  let ok = 0
  for (let i = 0; i < max + 10; i++) if ((await hit(name, { ...a, status: 200 })).status !== 429) ok++
  check(ok === max + 10, `${max + 10} successful requests one after another all pass (passed ${ok})`)
  await new Promise((r) => setTimeout(r, 1500))   // the store's decrements land after the replies
  const failed = await many(name, { ...a, status: 401 }, max)
  check(failed === max, `then ${max} failures pass (passed ${failed})`)
  check((await hit(name, { ...a, status: 401 })).status === 429, `failure ${max + 1} is refused`)
}

if (mode === 'second') {
  // A second server process: shared limits continue, in-memory ones start fresh.
  const [email, user] = process.argv.slice(3)
  check((await hit('auth', { body: { email } })).status === 429, 'shared (authLimiter): still refused on a second server')
  check((await hit('authenticated', { user })).status !== 429, 'in memory (authenticatedLimiter): starts again on a second server')
  server.close()
  process.exit(failures ? 1 : 0)
}

if (mode === 'dbdown') {
  // Database unreachable: the shared store falls back to this server's memory.
  const started = Date.now()
  const a = { ip: ip() }
  const passed = await many('contactForm', a, 5)
  check(passed === 5, `database down: 5 contact form requests pass (passed ${passed})`)
  check((await hit('contactForm', a)).status === 429, 'database down: request 6 is still refused (per-server count)')
  check(Date.now() - started < 30_000, `database down: answers without hanging (${Date.now() - started} ms)`)
  server.close()
  process.exit(failures ? 1 : 0)
}

// ── per account (signed in) ──────────────────────────────────────────────────
for (const [name, max] of [['authenticated', 1000], ['admin', 2000], ['tracking', 400], ['emergency', 30],
  ['assistant', 60], ['messagingRead', 300], ['messagingSend', 30]] as const) {
  const u = 'user-' + rnd()
  await limitScenario(name, max, { user: u, ip: ip() }, [{ user: u, ip: ip() }], [{ user: 'user-' + rnd(), ip: ip() }])
}

// ── per address ──────────────────────────────────────────────────────────────
for (const [name, max] of [['global', 200], ['session', 300], ['authStatus', 200], ['resetRequestIp', 20],
  ['passkeyOptions', 300], ['contactForm', 5], ['publicAssistantIp', 100]] as const) {
  const a = ip()
  await limitScenario(name, max, { ip: a }, [{ ip: a, user: 'user-' + rnd() }], [{ ip: ip() }])
}

// ── per identifier the request carries ───────────────────────────────────────
{
  const email = `Someone-${rnd()}@Example.com`
  await limitScenario('auth', 10, { ip: ip(), body: { email } },
    [{ ip: ip(), body: { email: '  ' + email.toLowerCase() + ' ' } }],          // other address, same email in other case
    [{ ip: ip(), body: { email: `other-${rnd()}@example.com` } }])
  const tok = randomUUID() + randomUUID()
  await limitScenario('passwordReset', 30, { ip: ip(), body: { token: tok } }, [{ ip: ip(), body: { token: tok } }],
    [{ ip: ip(), body: { token: randomUUID() } }])
  const etok = randomUUID()
  await limitScenario('passkeyEnroll', 30, { ip: ip(), body: { token: etok } }, [{ ip: ip(), body: { token: etok } }],
    [{ ip: ip(), body: { token: randomUUID() } }])
  const cred = 'cred-' + rnd()
  const shared = ip()
  await limitScenario('passkeyAuth', 30, { ip: shared, body: { credential: { id: cred } } },
    [{ ip: ip(), body: { credential: { id: cred } } }],
    [{ ip: shared, body: { credential: { id: 'cred-' + rnd() } } }])   // another passkey on the same network
  const vid = randomUUID()
  const office = ip()
  await limitScenario('publicAssistant', 20, { ip: office, body: { visitor_id: vid } },
    [{ ip: ip(), body: { visitor_id: vid } }],
    [{ ip: office, body: { visitor_id: randomUUID() } }])               // another browser on the same network
  const noId = ip()
  await limitScenario('publicAssistant', 20, { ip: noId, body: { visitor_id: 'not-a-uuid' } },
    [{ ip: noId }], [{ ip: ip() }])                                    // no valid id: counted per address
}

// ── files: per account (session or signed pass), else per address ────────────
{
  const u = 'user-' + rnd()
  await limitScenario('files', 1000, { user: u, ip: ip() }, [{ user: u, ip: ip() }], [{ user: 'user-' + rnd() }])
  const pu = 'user-' + rnd()
  const pass = () => `?g=${encodeURIComponent(makeGrant('r2://test/' + rnd(), pu, randomUUID()))}`
  console.log('files: a web pass counts for the account it was signed for')
  const viaPass = await many('files', { ip: ip(), query: pass() }, 1000)
  check(viaPass === 1000, `1000 pass requests (passed ${viaPass})`)
  check((await hit('files', { ip: ip(), query: pass() })).status === 429, 'pass request 1001 is refused')
  check((await hit('files', { ip: ip(), user: pu })).status === 429, 'the same account by session is refused too')
  check((await hit('files', { ip: ip(), query: '?g=forged' })).status !== 429, 'a forged pass is not counted for that account')
  const a = ip()
  await limitScenario('files', 1500, { ip: a }, [{ ip: a }], [{ ip: ip() }])
}

// ── failures only ────────────────────────────────────────────────────────────
await failuresOnly('stepUp', 5, { user: 'user-' + rnd(), ip: ip() })
await failuresOnly('failedSignInIp', 100, { ip: ip() })

// ── a second server, and the database down ───────────────────────────────────
console.log('second server / restart')
{
  const email = `restart-${rnd()}@example.com`
  const user  = 'user-' + rnd()
  await many('auth', { body: { email } }, 11)
  await many('authenticated', { user }, 1001)
  const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'second', email, user], { stdio: 'inherit', env: process.env })
  check(r.status === 0, 'second server process checks passed')
}
console.log('database unreachable')
{
  const r = spawnSync(process.execPath, [...process.execArgv, process.argv[1], 'dbdown'], {
    stdio: 'inherit', env: { ...process.env, DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none' },
  })
  check(r.status === 0, 'database-down process checks passed')
}

// ── clean up this run's counters (TEST database only) ────────────────────────
const { pool } = await import('../src/lib/database.js')
const del = await pool.query('DELETE FROM public.rate_limit_counters')
console.log(`\ncleared ${del.rowCount} test counters`)
await pool.end()
server.close()
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
