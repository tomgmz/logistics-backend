import { supabase } from '../../lib/supabase.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { notifyStage } from './notification.service.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'

/**
 * Reminds the crew of an assigned booking twice before the driver's call time,
 * 3 hours and 1 hour ahead (user 2026-12-02), in the mobile app (row + realtime
 * + push).
 *
 * The call time is the one operations set in the Trip Planner
 * (`bookings.driver_call_time`): when the driver should start the delivery so
 * the truck is at the pickup point by the client's pick-up time. With none set
 * (user 2026-12-02) the same two reminders count down to the client's pick-up
 * time instead, worded as the pick-up time, not a leave time; setting a driver
 * call time later moves the instant, so the new time gets its own pair. Not a
 * gate: the driver may start earlier, and a booking already started is not
 * reminded at all.
 *
 * Once per call instant and stage: `driver_call_early_reminder_for` (3 hours)
 * and `driver_call_reminder_for` (1 hour) hold the instant each reminder went
 * out for, written only after the fan-out resolves. Moving the call time stops
 * them matching, so the new time gets its own pair. A call time set inside a
 * window is reminded on the next tick with the time actually left: set 2 hours
 * ahead → the early one now ("in 2 hours"), the 1-hour one later; set 30 min
 * ahead → only the 1-hour one ("in 30 minutes"). One already past is left alone.
 *
 * Same in-process shape as the fleet re-check and license expiry schedulers.
 */

const PH_OFFSET = '+08:00'

const MINUTE_MS = 60 * 1000
const LEAD_MS   = 60 * MINUTE_MS       // the last reminder
const EARLY_MS  = 3 * 60 * MINUTE_MS   // the first reminder
const DAY_MS    = 24 * 60 * MINUTE_MS
const TICK_MS   = 5 * MINUTE_MS

interface CandidateRow {
  booking_id:               string
  schedule_date:            string
  call_time:                string | null
  driver_call_time:         string | null
  driver_call_date:         string | null
  driver_call_reminder_for: string | null
  driver_call_early_reminder_for: string | null
}

/** schedule_date + an `HH:MM[:SS]` time, PH time, as a UTC instant. */
export function callAt(scheduleDate: string, time: string | null): Date | null {
  const day = String(scheduleDate ?? '').slice(0, 10)
  const hm  = String(time ?? '').slice(0, 8).replace(/^(\d{2}:\d{2})$/, '$1:00')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}:\d{2}$/.test(hm)) return null
  const at = new Date(`${day}T${hm}${PH_OFFSET}`)
  return Number.isNaN(at.getTime()) ? null : at
}

/** "9:05 AM", PH time. */
export function formatClock(at: Date): string {
  return new Intl.DateTimeFormat('en-PH', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila',
  }).format(at)
}

/** The client's pick-up time ("8:00 AM"), or undefined. */
export function pickupLabel(scheduleDate: string, callTime: string | null): string | undefined {
  const at = callAt(scheduleDate, callTime)
  return at ? formatClock(at) : undefined
}

/** Assigned bookings around today — a narrow window keeps the tick cheap. */
async function findCandidates(now: Date): Promise<CandidateRow[]> {
  const dateOnly = (d: Date) => d.toISOString().slice(0, 10)
  const from = dateOnly(new Date(now.getTime() - DAY_MS))
  const to   = dateOnly(new Date(now.getTime() + 2 * DAY_MS))
  const { data, error } = await supabase
    .from('bookings')
    .select('booking_id, schedule_date, call_time, driver_call_time, driver_call_date, driver_call_reminder_for, driver_call_early_reminder_for')
    .eq('status', 'assigned')
    // The booking is around today, or its driver call is (a call may be set
    // any day before the booking, so the booking itself can be days away).
    .or(
      `and(schedule_date.gte.${from},schedule_date.lte.${to}),` +
      `and(driver_call_date.gte.${from},driver_call_date.lte.${to})`,
    )

  if (error) throw error
  return (data ?? []) as CandidateRow[]
}

/** One pass. Exported so it can be driven from a script. */
export async function runDriverCallTick(now = new Date()): Promise<number> {
  const rows = await findCandidates(now)
  let sent = 0

  for (const row of rows) {
    // The driver's call has its own day (the booking day or any day before).
    // With none set, the reminders count down to the client's pick-up time
    // instead (user 2026-12-02), so a driver is never left unreminded.
    const byPickup = !row.driver_call_time
    const at = byPickup
      ? callAt(row.schedule_date, row.call_time)
      : callAt(row.driver_call_date ?? row.schedule_date, row.driver_call_time)
    if (!at) continue

    const left = at.getTime() - now.getTime()
    if (left <= 0 || left > EARLY_MS) continue

    // Inside the last hour → the 1-hour reminder; between 3 h and 1 h → the
    // early one. Each is sent once per call instant.
    const final  = left <= LEAD_MS
    const sentFor = final ? row.driver_call_reminder_for : row.driver_call_early_reminder_for
    if (sentFor && Date.parse(sentFor) === at.getTime()) continue

    try {
      const booking = await BookingModel.findById(row.booking_id)
      if (!booking || booking.status !== 'assigned') continue

      await notifyStage('driver_call_reminder', booking, {
        callTimeLabel: formatClock(at),
        minutesLeft:   Math.max(1, Math.round(left / MINUTE_MS)),
        pickupTimeLabel: pickupLabel(row.schedule_date, row.call_time),
        byPickupTime:  byPickup,
      })
      await BookingModel.markDriverCallReminded(row.booking_id, at, final ? 'final' : 'early')
      sent++
    } catch (err) {
      console.error('[driver-call] reminder failed for booking', row.booking_id, err)
      logSystemError('driver-call.scheduler', 'cron_job', err, { booking_id: row.booking_id })
    }
  }

  // Heartbeat on success too, so the IT Admin dashboard can tell a quiet hour
  // from a stopped scheduler.
  logSystem({
    log_level:  'info',
    event_type: 'cron_job',
    source:     'driver-call.scheduler',
    message:    `Driver call time tick: ${sent} reminder(s) sent`,
    metadata:   { candidates: rows.length, sent },
  })

  return sent
}

let timer: NodeJS.Timeout | null = null

// One pass at a time, so two overlapping passes never both read an unstamped
// booking and both send. A pass asked for while one runs becomes one follow-up.
let running: Promise<void> | null = null
let rerun = false

function tick(): void {
  if (running) { rerun = true; return }
  running = runDriverCallTick()
    .then(() => undefined)
    .catch((err) => {
      console.error('[driver-call] tick failed', err)
      logSystemError('driver-call.scheduler', 'cron_job', err)
    })
    .finally(() => {
      running = null
      if (rerun) { rerun = false; tick() }
    })
}

/**
 * Check now instead of on the next tick — called after operations sets a call
 * time, so one set inside 3 hours is reminded straight away. Never throws.
 */
export function requestDriverCallCheck(): void {
  tick()
}

/** Start the recurring tick. Safe to call once at boot; a second call is ignored. */
export function startDriverCallScheduler(): void {
  if (timer) return

  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  setTimeout(tick, 15_000).unref?.()
}
