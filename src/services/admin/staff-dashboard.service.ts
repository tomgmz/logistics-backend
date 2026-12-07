import { pool } from '../../lib/database.js'
import { supabase } from '../../lib/supabase.js'
import { phDay } from '../../lib/ph-date.js'
import { getAllTrucks } from './truck.service.js'

/**
 * The staff dashboards: what is waiting on each desk, plus the Company
 * Administrator's analytics.
 *
 * One read for every staff role. The web picks what each role sees (the General
 * Manager's approvals, Operations' assignments and problems, the Fleet Manager's
 * vehicles); everything here is counts and short lists of references, nothing a
 * staff member couldn't already open in their own modules.
 */

const DAY_MS        = 24 * 60 * 60 * 1000
const SERIES_DAYS   = 14
const TOP_CLIENT_WINDOW_DAYS = 30
const LIST_LIMIT    = 5

interface BookingRow {
  booking_id:               string
  reference_number:         string | null
  status:                   string
  gm_status:                string | null
  client_cancelled_at?:     string | null
  origin:                   string | null
  schedule_date:            string | null
  call_time:                string | null
  created_at:               string
  delivered_at:             string | null
  completion_confirmed_at:  string | null
  client_issue_reported_at: string | null
  client_issue_resolved_at: string | null
  fleet_return_at:          string | null
  paused_at?:               string | null
  stopped_since?:           string | null
  stopped_checked_at?:      string | null
  no_location_since?:       string | null
  no_location_checked_at?:  string | null
  clients:                  { company_name: string | null } | { company_name: string | null }[] | null
}

export interface DashboardBooking {
  booking_id:       string
  reference_number: string | null
  client:           string | null
  origin:           string | null
  schedule_date:    string | null
  call_time:        string | null
  status:           string
}

export interface DashboardVehicle {
  truck_id:     string
  plate_number: string
  reason:       string
}

function toItem(b: BookingRow): DashboardBooking {
  const client = Array.isArray(b.clients) ? b.clients[0] : b.clients
  return {
    booking_id:       b.booking_id,
    reference_number: b.reference_number,
    client:           client?.company_name ?? null,
    origin:           b.origin,
    schedule_date:    b.schedule_date,
    call_time:        b.call_time,
    status:           b.status,
  }
}

function bySchedule(a: BookingRow, b: BookingRow): number {
  return `${a.schedule_date ?? ''} ${a.call_time ?? ''}`.localeCompare(`${b.schedule_date ?? ''} ${b.call_time ?? ''}`)
}

/** Count plus the first few, soonest first. */
function queue(rows: BookingRow[]) {
  return { count: rows.length, items: [...rows].sort(bySchedule).slice(0, LIST_LIMIT).map(toItem) }
}

/** The status-mix slice: a client's own cancel is "Cancelled", apart from 8338's "Rejected". */
function mixKey(b: BookingRow): string {
  return b.status === 'cancelled' && b.client_cancelled_at ? 'client_cancelled' : b.status
}

async function loadBookings(): Promise<BookingRow[]> {
  const { data, error } = await supabase
    .from('bookings')
    .select(`
      booking_id, reference_number, status, gm_status, origin, schedule_date, call_time,
      created_at, delivered_at, completion_confirmed_at,
      client_issue_reported_at, client_issue_resolved_at, fleet_return_at,
      delayed_since, paused_at, late_start_for, client_cancelled_at,
      stopped_since, stopped_checked_at, no_location_since, no_location_checked_at,
      clients ( company_name )
    `)
  if (error) throw error
  return (data ?? []) as unknown as BookingRow[]
}

async function openDriverReports(): Promise<number> {
  const { count, error } = await supabase
    .from('driver_reports')
    .select('report_id', { count: 'exact', head: true })
    .in('status', ['reported', 'acknowledged'])
  if (error) throw error
  return count ?? 0
}

async function flaggedVendorDrivers(): Promise<number> {
  const { data, error } = await supabase
    .from('drivers')
    .select('driver_id, users!drivers_user_id_fkey!inner ( status )')
    .eq('is_external', true)
    .eq('users.status', 'inactive')
  if (error) throw error
  return (data ?? []).length
}

/** `YYYY-MM-DD` in PH time for `days` days back from today, oldest first. */
function lastDays(days: number): string[] {
  const now = Date.now()
  return Array.from({ length: days }, (_, i) => phDay(now - (days - 1 - i) * DAY_MS))
}

// ── Weekly / Monthly analytics (dashboard chart toggle, 2026-11-27) ─────────
// The chart buckets by week (Monday start, ISO) or calendar month, 12 of each;
// the status donut and busiest clients count the last 7 or 30 days (rolling, so
// they are never empty on a Monday or the 1st).

export type AnalyticsPeriod = 'weekly' | 'monthly'
const BUCKETS = 12
const WINDOW_DAYS: Record<AnalyticsPeriod, number> = { weekly: 7, monthly: 30 }

/** The Monday of a PH `YYYY-MM-DD` (pure date math, no zone involved). */
function weekStart(day: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}
const monthStart = (day: string) => `${day.slice(0, 7)}-01`

/** The 12 bucket starts ending with the current one, oldest first. */
function bucketStarts(period: AnalyticsPeriod, today: string): string[] {
  const d = new Date(`${(period === 'weekly' ? weekStart : monthStart)(today)}T00:00:00Z`)
  return Array.from({ length: BUCKETS }, (_, i) => {
    const x = new Date(d)
    if (period === 'weekly') x.setUTCDate(x.getUTCDate() - (BUCKETS - 1 - i) * 7)
    else x.setUTCMonth(x.getUTCMonth() - (BUCKETS - 1 - i))
    return x.toISOString().slice(0, 10)
  }).sort()
}

function periodAnalytics(bookings: BookingRow[], period: AnalyticsPeriod, today: string) {
  const toBucket = period === 'weekly' ? weekStart : monthStart
  const starts    = bucketStarts(period, today)
  const created   = new Map(starts.map((s) => [s, 0]))
  const delivered = new Map(starts.map((s) => [s, 0]))
  const since     = Date.now() - WINDOW_DAYS[period] * DAY_MS
  const statusMix: Record<string, number> = {}
  const byClient  = new Map<string, number>()
  let total = 0

  for (const b of bookings) {
    const c = toBucket(phDay(new Date(b.created_at)))
    if (created.has(c)) created.set(c, created.get(c)! + 1)
    if (b.delivered_at) {
      const d = toBucket(phDay(new Date(b.delivered_at)))
      if (delivered.has(d)) delivered.set(d, delivered.get(d)! + 1)
    }
    if (Date.parse(b.created_at) < since) continue
    total++
    statusMix[mixKey(b)] = (statusMix[mixKey(b)] ?? 0) + 1
    const name = toItem(b).client ?? 'Unknown client'
    byClient.set(name, (byClient.get(name) ?? 0) + 1)
  }

  return {
    window_days: WINDOW_DAYS[period],
    series:      starts.map((s) => ({ start: s, created: created.get(s)!, delivered: delivered.get(s)! })),
    status_mix:  statusMix,
    top_clients: [...byClient.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([client, count]) => ({ client, count })),
    total,
  }
}

/** Client conversations passed to the team and not answered yet. */
async function waitingConversations(): Promise<number> {
  const { count, error } = await supabase
    .from('support_conversations').select('conversation_id', { count: 'exact', head: true }).eq('status', 'waiting')
  if (error) throw error
  return count ?? 0
}

export async function getStaffDashboard() {
  const [bookings, trucks, reports, flaggedVendors, waitingClients] = await Promise.all([
    loadBookings(),
    getAllTrucks(),
    openDriverReports(),
    flaggedVendorDrivers(),
    waitingConversations(),
  ])
  // Late confirmations (after a driver swap) waiting for Accept / Dismiss.
  const { rows: lateRows } = await pool.query<{ booking_id: string }>(
    `SELECT DISTINCT booking_id FROM late_confirmations WHERE status = 'pending'`).catch(() => ({ rows: [] as { booking_id: string }[] }))
  const lateIds = new Set(lateRows.map((r) => r.booking_id))

  const today    = phDay()
  const tomorrow = phDay(Date.now() + DAY_MS)

  const gmPending      = bookings.filter((b) => b.status === 'pending' && b.gm_status === 'pending')
  const opsPending     = bookings.filter((b) => b.status === 'approved')
  const dispatchToday  = bookings.filter((b) => b.status === 'assigned' && b.schedule_date === today)
  const dispatchTomorrow = bookings.filter((b) => b.status === 'assigned' && b.schedule_date === tomorrow)
  const inTransit      = bookings.filter((b) => b.status === 'in_transit')
  // Not at the pick-up point by the client's pick-up time (delay.scheduler); a
  // paused one is explained by its pause instead.
  const delayed        = bookings.filter((b) => ['approved', 'assigned', 'in_transit'].includes(b.status) && !!(b as any).delayed_since && !(b as any).paused_at)
  // Still Assigned 15+ min after its call time (late-start.scheduler).
  const lateStart      = bookings.filter((b) => b.status === 'assigned' && !!(b as any).late_start_for)
  const lateConfirmations = bookings.filter((b) => lateIds.has(b.booking_id))
  // On the road and not moving for 30 min, or the phone silent for 30 min
  // (vehicle-idle.scheduler), until the office marks it Checked.
  const notMoving      = bookings.filter((b) => b.status === 'in_transit' && !b.paused_at && (
    (!!b.stopped_since && !b.stopped_checked_at) ||
    (!!b.no_location_since && !b.no_location_checked_at)))
  const openIssues     = bookings.filter((b) =>
    b.status === 'delivered' && !!b.client_issue_reported_at && !b.client_issue_resolved_at)
  const awaitingClient = bookings.filter((b) =>
    b.status === 'delivered' && !(b.client_issue_reported_at && !b.client_issue_resolved_at))
  const awaitingReturn = bookings.filter((b) =>
    (b.status === 'delivered' || b.status === 'completed' || b.status === 'failed') && !b.fleet_return_at && (!!b.delivered_at || b.status === 'failed'))

  // Vehicles, with the reason each one needs a look. A vehicle is listed once,
  // under its most pressing reason.
  const live = (trucks as any[]).filter((t) => t.status !== 'archived')
  const vehicles: Record<string, DashboardVehicle[]> = {
    return_odometer_due: [], recheck_due: [], failed_inspection: [], service_overdue: [], service_due_soon: [],
  }
  for (const t of live) {
    const item = (reason: string) => ({ truck_id: t.truck_id, plate_number: t.plate_number, reason })
    const latest = t.latest_inspection
    if (t.return_odometer_due) vehicles.return_odometer_due.push(item('Return odometer due'))
    if (latest && !latest.passed) vehicles.failed_inspection.push(item('Failed BLOWBAGETS'))
    else if (!latest || t.status === 'recheck_due' ||
             (t.last_fleet_return_at && latest.inspected_at <= t.last_fleet_return_at)) {
      vehicles.recheck_due.push(item(latest ? 'BLOWBAGETS re-check due' : 'Never inspected'))
    }
    if (t.service_status?.state === 'overdue')  vehicles.service_overdue.push(item('Service overdue'))
    if (t.service_status?.state === 'due_soon') vehicles.service_due_soon.push(item('Service due soon'))
  }
  const fleetStatus = live.reduce<Record<string, number>>((acc, t) => {
    acc[t.status] = (acc[t.status] ?? 0) + 1
    return acc
  }, {})

  // Analytics (Company Administrator): the last two weeks of bookings created
  // and delivered, the status mix, and the busiest clients this month.
  const days    = lastDays(SERIES_DAYS)
  const created = new Map(days.map((d) => [d, 0]))
  const delivered = new Map(days.map((d) => [d, 0]))
  for (const b of bookings) {
    const c = phDay(new Date(b.created_at))
    if (created.has(c)) created.set(c, created.get(c)! + 1)
    if (b.delivered_at) {
      const d = phDay(new Date(b.delivered_at))
      if (delivered.has(d)) delivered.set(d, delivered.get(d)! + 1)
    }
  }
  const statusMix = bookings.reduce<Record<string, number>>((acc, b) => {
    acc[mixKey(b)] = (acc[mixKey(b)] ?? 0) + 1
    return acc
  }, {})
  const since   = Date.now() - TOP_CLIENT_WINDOW_DAYS * DAY_MS
  const byClient = new Map<string, number>()
  for (const b of bookings) {
    if (Date.parse(b.created_at) < since) continue
    const name = toItem(b).client ?? 'Unknown client'
    byClient.set(name, (byClient.get(name) ?? 0) + 1)
  }

  return {
    generated_at: new Date().toISOString(),
    queues: {
      gm_pending:        queue(gmPending),
      ops_pending:       queue(opsPending),
      dispatch_today:    queue(dispatchToday),
      dispatch_tomorrow: queue(dispatchTomorrow),
      in_transit:        queue(inTransit),
      open_issues:       queue(openIssues),
      delayed:           queue(delayed),
      late_start:        queue(lateStart),
      not_moving:        queue(notMoving),
      late_confirmations: queue(lateConfirmations),
      awaiting_client:   queue(awaitingClient),
      awaiting_return:   queue(awaitingReturn),
    },
    vehicles: {
      total:   live.length,
      status:  fleetStatus,
      ...Object.fromEntries(Object.entries(vehicles).map(([k, v]) => [k, { count: v.length, items: v.slice(0, LIST_LIMIT) }])),
    },
    open_driver_reports:    reports,
    // Client support conversations waiting for our team (Support → Conversations).
    support_waiting: { count: waitingClients },
    flagged_vendor_drivers: flaggedVendors,
    analytics: {
      series:      days.map((d) => ({ day: d, created: created.get(d)!, delivered: delivered.get(d)! })),
      status_mix:  statusMix,
      top_clients: [...byClient.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([client, count]) => ({ client, count })),
      totals: {
        bookings:  bookings.length,
        completed: statusMix.completed ?? 0,
        cancelled: (statusMix.cancelled ?? 0) + (statusMix.client_cancelled ?? 0),
      },
      // The Weekly / Monthly toggle's data. The fields above stay for a web
      // build that predates the toggle.
      periods: {
        weekly:  periodAnalytics(bookings, 'weekly', today),
        monthly: periodAnalytics(bookings, 'monthly', today),
      },
    },
  }
}
