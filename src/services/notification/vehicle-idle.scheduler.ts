import { supabase } from '../../lib/supabase.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { notifyStage } from './notification.service.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'
import { formatClock } from './driver-call.scheduler.js'

/**
 * Not moving / No location (user 2026-12-08): the office's warning that a
 * truck on the road has stopped somewhere it shouldn't, or that its phone has
 * gone quiet, so someone calls the driver.
 *
 * Industry: fleet systems call this a "long stop" or "stop time" alert, set
 * per fleet (Azuga ships 20 min, CalAmp and Geotab leave it to the fleet).
 * The user chose 30 min: Metro Manila standstills rarely last that long
 * without the truck moving 150 m. A silent device ("not reporting") is its own
 * alert everywhere, so No location is separate from Not moving.
 *
 *   Not moving   the positions of the last STOP_MS all within STAY_M of the
 *                latest one, that latest one more than NEAR_STOP_M from the
 *                pick-up point and every drop-off. Cleared once the truck is
 *                MOVED_M from where it stopped (wider than STAY_M, so GPS
 *                drift around a parked truck never clears and re-sets it), or
 *                when it reaches a stop.
 *   No location  the phone reported earlier in this delivery but nothing for
 *                SILENT_MS. A booking that never reported (an app too old to
 *                track) is left alone: it would be flagged on every trip.
 *
 * Only In Transit, not paused (the pause is the explanation) and no breakdown
 * waiting for the office (breakdown.scheduler already chases that). The
 * Operations Manager + Company Administrator are told, then every REMIND_MS
 * until it moves or someone marks it Checked (vehicle-idle.service.ts); the
 * repeats stop STOP_REMIND_MS after it began (the mark stays). The client is
 * never told: a stop is not a delay, and the Delayed mark speaks to them.
 */

const MINUTE_MS      = 60_000
const TICK_MS        = 5 * MINUTE_MS
const STOP_MS        = 30 * MINUTE_MS
const SILENT_MS      = 30 * MINUTE_MS
const REMIND_MS      = 30 * MINUTE_MS
const STOP_REMIND_MS = 24 * 60 * MINUTE_MS
/** How far back the stay is traced: a stop is caught 30 min in, so 2 h is plenty. */
const LOOKBACK_MS    = 2 * 60 * MINUTE_MS
/** Radius of "the same spot" while it stays. */
const STAY_M         = 150
/** Distance from the spot it stopped at that counts as moving again. */
const MOVED_M        = 300
/** Waiting at the gate or a bay is expected, not a stop on the road. */
const NEAR_STOP_M    = 300
/** Fixes less accurate than this are ignored (a weak signal jumps around). */
const MAX_ACCURACY_M = 100

const CLEAR_STOPPED = { stopped_since: null, stopped_reminded_at: null, stopped_checked_at: null }
const CLEAR_SILENT  = { no_location_since: null, no_location_reminded_at: null, no_location_checked_at: null }

interface Row {
  booking_id:              string
  status:                  string
  paused_at:               string | null
  breakdown_reported_at:   string | null
  origin_latitude:         number | string | null
  origin_longitude:        number | string | null
  stopped_since:           string | null
  stopped_reminded_at:     string | null
  stopped_checked_at:      string | null
  no_location_since:       string | null
  no_location_reminded_at: string | null
  no_location_checked_at:  string | null
  booking_destinations:    { latitude: number | string | null; longitude: number | string | null }[] | null
}

const COLUMNS =
  'booking_id, status, paused_at, breakdown_reported_at, origin_latitude, origin_longitude, ' +
  'stopped_since, stopped_reminded_at, stopped_checked_at, ' +
  'no_location_since, no_location_reminded_at, no_location_checked_at, ' +
  'booking_destinations ( latitude, longitude )'

interface Fix { recorded_at: string; latitude: number | string; longitude: number | string }
interface Point { lat: number; lng: number }

function metres(a: Point, b: Point): number {
  const R = 6_371_000
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

function point(lat: unknown, lng: unknown): Point | null {
  if (lat == null || lng == null) return null
  const p = { lat: Number(lat), lng: Number(lng) }
  return Number.isFinite(p.lat) && Number.isFinite(p.lng) ? p : null
}

const at = (f: Fix): Point => ({ lat: Number(f.latitude), lng: Number(f.longitude) })

/** The pick-up point and every drop-off with coordinates. */
function stopsOf(r: Row): Point[] {
  return [point(r.origin_latitude, r.origin_longitude),
          ...(r.booking_destinations ?? []).map((d) => point(d.latitude, d.longitude))]
    .filter((p): p is Point => p !== null)
}

/** The newest fix for the booking, any accuracy: only its time matters. */
async function newestFix(bookingId: string): Promise<Fix | null> {
  const { data, error } = await supabase
    .from('driver_location_history')
    .select('recorded_at, latitude, longitude')
    .eq('booking_id', bookingId)
    .order('recorded_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return (data as Fix | null) ?? null
}

/** Usable fixes since `fromIso`, in the order asked. */
async function goodFixes(bookingId: string, fromIso: string, ascending: boolean, limit: number): Promise<Fix[]> {
  const { data, error } = await supabase
    .from('driver_location_history')
    .select('recorded_at, latitude, longitude')
    .eq('booking_id', bookingId)
    .gte('recorded_at', fromIso)
    .or(`accuracy_m.is.null,accuracy_m.lte.${MAX_ACCURACY_M}`)
    .order('recorded_at', { ascending })
    .limit(limit)
  if (error) throw error
  return (data ?? []) as Fix[]
}

/**
 * When the truck stopped, if it is stopped now, else null. Already flagged:
 * still stopped while within MOVED_M of the first fix of that stay. Not
 * flagged: the earliest fix of the unbroken run within STAY_M of the latest,
 * when that run covers STOP_MS.
 */
async function stoppedSince(r: Row, now: number, stops: Point[]): Promise<string | null> {
  const recent = await goodFixes(r.booking_id, new Date(now - LOOKBACK_MS).toISOString(), false, 2000)
  const latest = recent[0]
  if (!latest) return null
  const here = at(latest)
  if (stops.some((s) => metres(here, s) <= NEAR_STOP_M)) return null

  if (r.stopped_since) {
    const [first] = await goodFixes(r.booking_id, r.stopped_since, true, 1)
    if (first && metres(at(first), here) <= MOVED_M) return r.stopped_since
    return null
  }

  let start = latest.recorded_at
  for (const f of recent.slice(1)) {
    if (metres(at(f), here) > STAY_M) break
    start = f.recorded_at
  }
  return Date.parse(latest.recorded_at) - Date.parse(start) >= STOP_MS ? start : null
}

async function update(bookingId: string, fields: Record<string, unknown>, guard?: string): Promise<boolean> {
  let q = supabase.from('bookings').update(fields).eq('booking_id', bookingId).eq('status', 'in_transit')
  // A reminder never goes out after the office marked it Checked in between.
  if (guard) q = q.is(guard, null)
  const { data, error } = await q.select('booking_id')
  if (error) throw error
  return (data ?? []).length > 0
}

async function clear(r: Row, fields: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from('bookings').update(fields).eq('booking_id', r.booking_id)
  if (error) throw error
}

type Result = 'stopped' | 'silent' | 'reminded' | 'cleared' | null

/** Set, repeat or leave one mark. */
async function mark(
  r: Row, now: number, kind: 'stopped' | 'no_location', since: string,
): Promise<Result> {
  const prefix   = kind === 'stopped' ? 'stopped' : 'no_location'
  const current  = r[`${prefix}_since` as const]
  const reminded = r[`${prefix}_reminded_at` as const]
  const checked  = r[`${prefix}_checked_at` as const]
  const stage    = kind === 'stopped' ? 'vehicle_not_moving_staff' : 'vehicle_no_location_staff'
  const extra    = (repeat: boolean) => ({
    callTimeLabel: formatClock(new Date(since)),
    minutesLeft:   Math.max(0, Math.round((now - Date.parse(since)) / MINUTE_MS)),
    repeat,
  })

  if (!current) {
    const nowIso = new Date(now).toISOString()
    if (!(await update(r.booking_id, {
      [`${prefix}_since`]: since, [`${prefix}_reminded_at`]: nowIso, [`${prefix}_checked_at`]: null,
    }))) return null
    const booking = await BookingModel.findById(r.booking_id)
    if (booking) await notifyStage(stage, booking, extra(false))
    return kind === 'stopped' ? 'stopped' : 'silent'
  }

  if (checked) return null
  if (now - Date.parse(current) >= STOP_REMIND_MS) return null
  if (now - Date.parse(reminded ?? current) < REMIND_MS) return null
  if (!(await update(r.booking_id, { [`${prefix}_reminded_at`]: new Date(now).toISOString() }, `${prefix}_checked_at`))) return null
  const booking = await BookingModel.findById(r.booking_id)
  if (booking) await notifyStage(stage, booking, extra(true))
  return 'reminded'
}

async function evaluate(r: Row, now: number): Promise<Result> {
  const flagged = !!(r.stopped_since || r.no_location_since)
  const watch   = r.status === 'in_transit' && !r.paused_at && !r.breakdown_reported_at
  if (!watch) {
    if (flagged) { await clear(r, { ...CLEAR_STOPPED, ...CLEAR_SILENT }); return 'cleared' }
    return null
  }

  const newest = await newestFix(r.booking_id)
  // Never reported on this delivery: an app without tracking, not a dead phone.
  if (!newest) {
    if (flagged) { await clear(r, { ...CLEAR_STOPPED, ...CLEAR_SILENT }); return 'cleared' }
    return null
  }

  if (now - Date.parse(newest.recorded_at) >= SILENT_MS) {
    // Silent: whether it moves is unknown, so a Not moving mark gives way.
    if (r.stopped_since) await clear(r, CLEAR_STOPPED)
    // A phone that came back for a moment and went quiet again is a new silence.
    let row = r
    if (r.no_location_since && Date.parse(r.no_location_since) !== Date.parse(newest.recorded_at)) {
      await clear(r, CLEAR_SILENT)
      row = { ...r, ...CLEAR_SILENT }
    }
    return mark(row, now, 'no_location', row.no_location_since ?? newest.recorded_at)
  }

  let result: Result = null
  if (r.no_location_since) { await clear(r, CLEAR_SILENT); result = 'cleared' }

  const since = await stoppedSince(r, now, stopsOf(r))
  if (!since) {
    if (r.stopped_since) { await clear(r, CLEAR_STOPPED); return 'cleared' }
    return result
  }
  return (await mark(r, now, 'stopped', since)) ?? result
}

/** One pass. Exported so it can be driven from a script. */
export async function runVehicleIdleTick(now = Date.now()): Promise<Record<string, number>> {
  const [moving, stopped, silent] = await Promise.all([
    supabase.from('bookings').select(COLUMNS).eq('status', 'in_transit'),
    supabase.from('bookings').select(COLUMNS).not('stopped_since', 'is', null),
    supabase.from('bookings').select(COLUMNS).not('no_location_since', 'is', null),
  ])
  if (moving.error)  throw moving.error
  if (stopped.error) throw stopped.error
  if (silent.error)  throw silent.error

  const rows = new Map<string, Row>()
  for (const r of [...(moving.data ?? []), ...(stopped.data ?? []), ...(silent.data ?? [])] as unknown as Row[]) {
    rows.set(r.booking_id, r)
  }

  const counts: Record<string, number> = { stopped: 0, silent: 0, reminded: 0, cleared: 0 }
  for (const r of rows.values()) {
    try {
      const res = await evaluate(r, now)
      if (res) counts[res]++
    } catch (err) {
      console.error('[vehicle-idle] evaluation failed for booking', r.booking_id, err)
      logSystemError('vehicle-idle.scheduler', 'cron_job', err, { booking_id: r.booking_id })
    }
  }

  logSystem({
    log_level:  'info',
    event_type: 'cron_job',
    source:     'vehicle-idle.scheduler',
    message:    `Not moving tick: ${counts.stopped} not moving, ${counts.silent} no location, ` +
                `${counts.reminded} reminded, ${counts.cleared} cleared`,
    metadata:   { checked: rows.size, ...counts },
  })
  return counts
}

let timer: NodeJS.Timeout | null = null
let running: Promise<void> | null = null
let rerun = false

function tick(): void {
  if (running) { rerun = true; return }
  running = runVehicleIdleTick()
    .then(() => undefined)
    .catch((err) => {
      console.error('[vehicle-idle] tick failed', err)
      logSystemError('vehicle-idle.scheduler', 'cron_job', err)
    })
    .finally(() => {
      running = null
      if (rerun) { rerun = false; tick() }
    })
}

/** Start the recurring tick. Safe to call once at boot; a second call is ignored. */
export function startVehicleIdleScheduler(): void {
  if (timer) return
  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  setTimeout(tick, 40_000).unref?.()
}
