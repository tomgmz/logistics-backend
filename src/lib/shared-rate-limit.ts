import { createHash } from 'crypto'
import { MemoryStore, type Options, type Store, type ClientRateLimitInfo } from 'express-rate-limit'
import { pool } from './database.js'
import { logSystemThrottled } from './log-system.js'

/**
 * Rate-limit counters kept in Postgres (public.rate_limit_counters), so a limit
 * holds across redeploys and is one count however many API servers run — the
 * Stripe / GitHub / Cloudflare model of one shared counter store, with the
 * database we already have instead of Redis.
 *
 * Used where the request already costs far more than one extra round trip (a
 * paid Gemini answer takes seconds). The general limiters on every route stay
 * in memory on purpose: a database write per request would slow the whole app.
 *
 * If the database can't be reached, counting falls back to this server's
 * memory (the old behaviour) instead of refusing everyone or letting everyone
 * through unlimited, and System Logs gets one warning an hour.
 */

/** Keys are hashed: they contain account ids, visitor ids and IP addresses. */
function hashKey(name: string, who: string): string {
  return createHash('sha256').update(`${name}\u0000${who}`).digest('hex').slice(0, 40)
}

const CLEANUP_EVERY_MS = 10 * 60_000
let lastCleanup = 0

/** Drop windows that ended over an hour ago. At most every 10 minutes per server. */
function cleanupSoon(): void {
  const now = Date.now()
  if (now - lastCleanup < CLEANUP_EVERY_MS) return
  lastCleanup = now
  pool.query(`DELETE FROM public.rate_limit_counters WHERE reset_at < now() - interval '1 hour'`)
    .catch((err: unknown) => console.error('[shared-rate-limit] cleanup failed:', err))
}

function storeFailed(name: string, err: unknown): void {
  logSystemThrottled('rate-limit.shared-store', 60 * 60_000, {
    log_level:  'warn',
    event_type: 'external_api',
    source:     'rate-limit.shared-store',
    message:    'The shared rate-limit counters could not be reached; this server is counting on its own until they are back.',
    metadata:   { limiter: name, error: err instanceof Error ? err.message : String(err) },
  })
}

/**
 * Add one hit to a window and return the count so far. A window that has ended
 * starts again at 1 with the new `resetAt`. One statement, so two servers
 * hitting the same key at once both count.
 */
export async function hitSharedCounter(name: string, who: string, resetAt: Date): Promise<ClientRateLimitInfo> {
  const { rows } = await pool.query<{ hits: number; reset_at: Date }>(
    `INSERT INTO public.rate_limit_counters AS c (key, hits, reset_at)
     VALUES ($1, 1, $2)
     ON CONFLICT (key) DO UPDATE SET
       hits     = CASE WHEN c.reset_at <= now() THEN 1 ELSE c.hits + 1 END,
       reset_at = CASE WHEN c.reset_at <= now() THEN EXCLUDED.reset_at ELSE c.reset_at END
     RETURNING hits, reset_at`,
    [hashKey(name, who), resetAt],
  )
  cleanupSoon()
  return { totalHits: Number(rows[0].hits), resetTime: new Date(rows[0].reset_at) }
}

/** An express-rate-limit store on rate_limit_counters, with a per-server fallback. */
export class SharedRateLimitStore implements Store {
  /** Counts from one server affect every other one. */
  localKeys = false
  prefix: string
  private windowMs = 60_000
  private readonly fallback = new MemoryStore()

  constructor(name: string) {
    this.prefix = name
  }

  init(options: Options): void {
    this.windowMs = options.windowMs
    this.fallback.init(options)
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    try {
      return await hitSharedCounter(this.prefix, key, new Date(Date.now() + this.windowMs))
    } catch (err) {
      storeFailed(this.prefix, err)
      return this.fallback.increment(key)
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await pool.query(
        `UPDATE public.rate_limit_counters SET hits = GREATEST(hits - 1, 0) WHERE key = $1`,
        [hashKey(this.prefix, key)],
      )
    } catch (err) {
      storeFailed(this.prefix, err)
      await this.fallback.decrement(key)
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await pool.query(`DELETE FROM public.rate_limit_counters WHERE key = $1`, [hashKey(this.prefix, key)])
    } catch (err) {
      storeFailed(this.prefix, err)
    }
    await this.fallback.resetKey(key)
  }

  shutdown(): void {
    this.fallback.shutdown()
  }
}
