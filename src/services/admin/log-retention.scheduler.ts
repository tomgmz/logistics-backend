import { supabase } from '../../lib/supabase.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'
import { LOG_KEEP_MONTHS, LOG_LIVE_MONTHS, logKeepCutoff, logLiveCutoff } from '../../lib/log-retention.js'

/**
 * Log retention (lib/log-retention.ts): deletes audit and system logs older
 * than 12 months, info system logs and sign-in history older than 3 months,
 * and closed issues quiet for 12 months. Moving rows into the Archive needs no
 * job: the Archive is the 3–12 month window of the same tables.
 *
 * Runs a few minutes after boot and then every 6 hours, not once a day: the
 * server restarts on every deploy, and a 24-hour timer that keeps being reset
 * would never fire. Each pass is cheap when nothing is due (indexed deletes
 * that find no rows). With more than one server process both may run; the
 * second finds nothing left.
 */

const FIRST_RUN_MS = 5 * 60 * 1000
const TICK_MS      = 6 * 60 * 60 * 1000
const BATCH        = 5000
/** Stops a runaway loop; 200 × 5000 = a million rows per kind per pass. */
const MAX_ROUNDS   = 200

type Removed = {
  audit_logs:        number
  system_logs:       number
  info_system_logs:  number
  login_history:     number
  system_log_issues: number
}

const KINDS: Array<keyof Removed> = ['audit_logs', 'system_logs', 'info_system_logs', 'login_history', 'system_log_issues']

/** One full pass: calls the batch delete until nothing more is due. Exported for scripts. */
export async function purgeOldLogs(now: Date = new Date()): Promise<Removed> {
  const total: Removed = { audit_logs: 0, system_logs: 0, info_system_logs: 0, login_history: 0, system_log_issues: 0 }
  const live = logLiveCutoff(now)
  const keep = logKeepCutoff(now)

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { data, error } = await supabase.rpc('purge_old_logs', {
      p_live_cutoff: live,
      p_keep_cutoff: keep,
      p_batch:       BATCH,
    })
    if (error) throw error
    const batch = data as Removed
    for (const k of KINDS) total[k] += batch[k] ?? 0
    // A full batch of any kind means there may be more of it.
    if (KINDS.every((k) => (batch[k] ?? 0) < BATCH)) break
  }
  return total
}

let timer: NodeJS.Timeout | null = null
let running = false

async function tick(): Promise<void> {
  if (running) return
  running = true
  try {
    const removed = await purgeOldLogs()
    // Heartbeat (info, so itself deleted at 3 months): a purge that stops
    // running is visible in System Logs before the tables grow.
    logSystem({
      log_level:  'info',
      event_type: 'cron_job',
      source:     'log-retention.scheduler',
      message:    `Log retention pass: ${removed.audit_logs} audit, ${removed.system_logs} system, ` +
                  `${removed.info_system_logs} info system, ${removed.login_history} sign-in, ` +
                  `${removed.system_log_issues} issue row(s) deleted`,
      metadata:   { ...removed, live_months: LOG_LIVE_MONTHS, keep_months: LOG_KEEP_MONTHS },
    })
  } catch (err) {
    console.error('[log-retention] pass failed', err)
    logSystemError('log-retention.scheduler', 'cron_job', err)
  } finally {
    running = false
  }
}

/** Start the purge. Safe to call once at boot; a second call is ignored. */
export function startLogRetentionScheduler(): void {
  if (timer) return
  const first = setTimeout(() => { void tick() }, FIRST_RUN_MS)
  first.unref?.()
  timer = setInterval(() => { void tick() }, TICK_MS)
  timer.unref?.()
}
