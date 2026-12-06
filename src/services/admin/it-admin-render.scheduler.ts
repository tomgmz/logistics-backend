import { activateOverdueStandins, archiveFinishedRenders, completeMissedHandovers } from './it-admin.service.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'

/**
 * IT Administrator handover, hourly. A handover ends the moment the successor
 * sets their own password (completeHandoverOnConfirm); this tick finishes any
 * that were confirmed but not closed, hands an overdue unconfirmed one to the
 * General Manager, and archives a previous IT Admin whose render date has come
 * (they keep access alongside their replacement until then, 2026-12-06).
 *
 * Same in-process shape as the license-expiry scheduler.
 */

const TICK_MS = 60 * 60 * 1000

let timer: NodeJS.Timeout | null = null
let running = false

async function tick(): Promise<void> {
  if (running) return
  running = true
  try {
    const closed = await completeMissedHandovers()
    // Day 30 with no confirmed replacement: the named Company Administrator
    // stand-in takes over and the outgoing IT Admin is archived (2026-11-06).
    const standins = await activateOverdueStandins()
    const ended = await archiveFinishedRenders()
    // Heartbeat on success too, so the IT Admin dashboard can tell a quiet hour
    // from a stopped scheduler.
    logSystem({
      log_level:  'info',
      event_type: 'cron_job',
      source:     'it-admin-render.scheduler',
      message:    `IT Administrator handover tick: ${closed} missed handover(s) completed, ${standins} stand-in(s) took over, ${ended} finished render(s) archived`,
      metadata:   { closed, standins, ended },
    })
  } catch (err) {
    console.error('[it-admin-render] tick failed', err)
    logSystemError('it-admin-render.scheduler', 'cron_job', err)
  } finally {
    running = false
  }
}

/** Start the recurring tick. Safe to call once at boot; a second call is ignored. */
export function startItAdminRenderScheduler(): void {
  if (timer) return

  timer = setInterval(() => { void tick() }, TICK_MS)
  timer.unref?.()
  setTimeout(() => { void tick() }, 25_000).unref?.()
}
