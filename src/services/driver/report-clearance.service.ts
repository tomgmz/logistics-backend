import { pool } from '../../lib/database.js'
import { isVehicleIncident, type DriverReport } from '../../types/driver/report.types.js'

/**
 * Is the vehicle a breakdown/accident report is about cleared to go back on the
 * road? A report that said the trip can't continue can't be resolved until it is
 * (user 2026-12-06, fixes 3A + 3F): a vehicle defect stays open until it is
 * repaired and signed off, as in Samsara, Motive and Fleetio, so closing the
 * report must not hide a vehicle that is still unsafe.
 *
 *   fleet vehicle   cleared when it is no longer Under Maintenance: the Fleet
 *                   Manager inspected it (or put it back) in Vehicle Management.
 *                   Any Under Maintenance counts, not only "held by this report":
 *                   a vehicle remembers only its latest report, so a check on the
 *                   report alone would let an older one close on a broken truck.
 *   vendor vehicle  no fleet record, so cleared when the booking has moved to a
 *                   different vehicle (another plate, or one of ours), or the
 *                   office recorded the vendor's confirmation it is fixed.
 *
 * A report the trip CAN continue from, one with no vehicle, a non-vehicle
 * incident, or one already resolved is never blocked.
 */

export interface ReportClearance {
  /** true while Resolve is refused. */
  blocked:  boolean
  kind:     'fleet' | 'vendor'
  plate:    string | null
  /** The fleet vehicle, for the "Open in Vehicle Management" link. */
  truck_id: string | null
  /** Why Resolve is refused, for the screen; null when not blocked. */
  message:  string | null
  /** Vendor only: the booking now runs on another vehicle. */
  replaced?: boolean
  /** Vendor only: the office's record of the vendor's confirmation. */
  vendor_fix?: { confirmed_at: string; confirmed_by: string | null; note: string | null } | null
}

type ClearanceInput = Pick<DriverReport,
  'report_id' | 'status' | 'incident_type' | 'trip_can_continue' | 'truck_id' | 'booking_id'
> & {
  vendor_vehicle_plate?:    string | null
  vendor_fix_confirmed_at?: string | null
  vendor_fix_confirmed_by?: string | null
  vendor_fix_note?:         string | null
}

/** A report whose vehicle has to be cleared before it can be resolved. */
export function needsClearance(r: ClearanceInput): boolean {
  return r.status !== 'resolved'
    && isVehicleIncident(r.incident_type)
    && r.trip_can_continue !== true
    && (!!r.truck_id || !!r.vendor_vehicle_plate)
}

export function fleetBlockMessage(plate: string): string {
  return `${plate} is still Under Maintenance. Put it back in service in Vehicle Management first.`
}

export function vendorBlockMessage(plate: string): string {
  return `The vendor's vehicle ${plate} is not cleared yet. Record the vendor's confirmation that it is fixed, ` +
    'or replace the vehicle on the booking first.'
}

/** Clearance for each report that needs one, keyed by report_id. Two queries at most. */
export async function clearanceFor(reports: ClearanceInput[]): Promise<Map<string, ReportClearance>> {
  const out     = new Map<string, ReportClearance>()
  const pending = reports.filter(needsClearance)
  if (pending.length === 0) return out

  const truckIds   = [...new Set(pending.map((r) => r.truck_id).filter((x): x is string => !!x))]
  const vendorRows = pending.filter((r) => !r.truck_id && r.vendor_vehicle_plate)
  const bookingIds = [...new Set(vendorRows.map((r) => r.booking_id).filter((x): x is string => !!x))]
  const confirmers = [...new Set(vendorRows.map((r) => r.vendor_fix_confirmed_by).filter((x): x is string => !!x))]

  const [trucks, deliveries, users] = await Promise.all([
    truckIds.length
      ? pool.query<{ truck_id: string; plate_number: string; status: string }>(
          `SELECT truck_id::text, plate_number, status::text FROM trucks WHERE truck_id = ANY($1::uuid[])`, [truckIds])
      : Promise.resolve({ rows: [] as { truck_id: string; plate_number: string; status: string }[] }),
    bookingIds.length
      ? pool.query<{ booking_id: string; truck_id: string | null; is_vendor_supplied: boolean | null; vendor_vehicle_plate: string | null }>(
          `SELECT DISTINCT ON (booking_id) booking_id::text, truck_id::text, is_vendor_supplied, vendor_vehicle_plate
             FROM deliveries WHERE booking_id = ANY($1::uuid[])
            ORDER BY booking_id, created_at DESC`, [bookingIds])
      : Promise.resolve({ rows: [] as { booking_id: string; truck_id: string | null; is_vendor_supplied: boolean | null; vendor_vehicle_plate: string | null }[] }),
    confirmers.length
      ? pool.query<{ user_id: string; name: string }>(
          `SELECT user_id::text, TRIM(CONCAT(first_name, ' ', last_name)) AS name FROM users WHERE user_id = ANY($1::uuid[])`, [confirmers])
      : Promise.resolve({ rows: [] as { user_id: string; name: string }[] }),
  ])
  const truckById    = new Map(trucks.rows.map((t) => [t.truck_id, t]))
  const deliveryByBk = new Map(deliveries.rows.map((d) => [d.booking_id, d]))
  const nameById     = new Map(users.rows.map((u) => [u.user_id, u.name || null]))

  for (const r of pending) {
    if (r.truck_id) {
      const t = truckById.get(r.truck_id)
      if (!t) continue
      const blocked = t.status === 'under_maintenance'
      out.set(r.report_id, {
        blocked, kind: 'fleet', plate: t.plate_number, truck_id: t.truck_id,
        message: blocked ? fleetBlockMessage(t.plate_number) : null,
      })
      continue
    }

    const plate = r.vendor_vehicle_plate!
    const d     = r.booking_id ? deliveryByBk.get(r.booking_id) : undefined
    // Another vehicle now runs the booking: one of ours, or a different vendor plate.
    const replaced = !!d && (!d.is_vendor_supplied || normPlate(d.vendor_vehicle_plate) !== normPlate(plate))
    const fix = r.vendor_fix_confirmed_at
      ? {
          confirmed_at: r.vendor_fix_confirmed_at,
          confirmed_by: r.vendor_fix_confirmed_by ? nameById.get(r.vendor_fix_confirmed_by) ?? null : null,
          note:         r.vendor_fix_note ?? null,
        }
      : null
    const blocked = !replaced && !fix
    out.set(r.report_id, {
      blocked, kind: 'vendor', plate, truck_id: null, replaced, vendor_fix: fix,
      message: blocked ? vendorBlockMessage(plate) : null,
    })
  }
  return out
}

/** The reports with `vehicle_clearance` filled in (null when none is needed). */
export async function withClearance<T extends ClearanceInput>(reports: T[]): Promise<(T & { vehicle_clearance: ReportClearance | null })[]> {
  const map = await clearanceFor(reports)
  return reports.map((r) => ({ ...r, vehicle_clearance: map.get(r.report_id) ?? null }))
}

/** A plate compared without spaces, hyphens or case ("VND 2039" = "vnd2039"). */
export function normPlate(p: string | null | undefined): string {
  return (p ?? '').replace(/[\s-]/g, '').toUpperCase()
}

/* ── Per booking: open driver reports, for Booking Management ─────────────── */

/** What the staff booking list and panel show about the driver's open reports. */
export interface BookingReportFlags {
  /** Open (unresolved) driver reports on the booking: the "Driver Reported" sub-tag. */
  driver_report_open: { count: number; incident_type: string | null; note: string | null } | null
  /** A vendor vehicle a "can't continue" report still holds: the "Vehicle out of service" badge (fix 2F). */
  vendor_vehicle_hold: { plate: string; message: string } | null
}

/**
 * Staff only (never sent to a client or a driver): the open driver reports on
 * each booking, newest first. One query for the reports, plus the clearance
 * check for vendor vehicles.
 */
export async function bookingReportFlags(bookingIds: string[]): Promise<Map<string, BookingReportFlags>> {
  const out = new Map<string, BookingReportFlags>()
  if (bookingIds.length === 0) return out
  const { rows } = await pool.query<ClearanceInput & { description: string | null; created_at: string }>(
    `SELECT report_id::text, booking_id::text, truck_id::text, status, incident_type, trip_can_continue,
            description, vendor_vehicle_plate, vendor_fix_confirmed_at, vendor_fix_confirmed_by::text, vendor_fix_note,
            created_at
       FROM driver_reports
      WHERE booking_id = ANY($1::uuid[]) AND status <> 'resolved'
      ORDER BY created_at DESC`,
    [bookingIds],
  )
  if (rows.length === 0) return out
  const clearance = await clearanceFor(rows)

  for (const r of rows) {
    const id  = r.booking_id!
    const cur = out.get(id) ?? { driver_report_open: null, vendor_vehicle_hold: null }
    if (!cur.driver_report_open) {
      cur.driver_report_open = { count: 0, incident_type: r.incident_type ?? null, note: r.description?.slice(0, 300) ?? null }
    }
    cur.driver_report_open.count++
    const c = clearance.get(r.report_id)
    if (!cur.vendor_vehicle_hold && c?.kind === 'vendor' && c.blocked && c.plate) {
      cur.vendor_vehicle_hold = { plate: c.plate, message: c.message ?? vendorBlockMessage(c.plate) }
    }
    out.set(id, cur)
  }
  return out
}

/* ── A vendor vehicle that isn't cleared can't be put on another booking ──── */

/**
 * Throws when this vendor plate has an open "can't continue" breakdown/accident
 * report on another booking and the vendor hasn't confirmed it fixed (fix 2F,
 * the plate check). The same booking's own report doesn't count: keeping the
 * vehicle it already has is not a new assignment.
 */
export async function assertVendorPlateCleared(plate: string | null | undefined, bookingId: string): Promise<void> {
  const p = normPlate(plate)
  if (!p) return
  const { rows: [hit] } = await pool.query<{ reference_number: string | null }>(
    `SELECT b.reference_number
       FROM driver_reports r
       LEFT JOIN bookings b ON b.booking_id = r.booking_id
      WHERE r.truck_id IS NULL
        AND upper(regexp_replace(COALESCE(r.vendor_vehicle_plate, ''), '[[:space:]-]', '', 'g')) = $1
        AND r.status <> 'resolved'
        AND r.incident_type IN ('vehicle_breakdown', 'accident')
        AND r.trip_can_continue IS NOT TRUE
        AND r.vendor_fix_confirmed_at IS NULL
        AND r.booking_id IS DISTINCT FROM $2::uuid
      ORDER BY r.created_at DESC
      LIMIT 1`,
    [p, bookingId],
  )
  if (hit) {
    throw new Error(
      `Vendor vehicle ${plate!.trim().toUpperCase()} has an open breakdown or accident report` +
      (hit.reference_number ? ` on ${hit.reference_number}` : '') +
      ' and is not cleared. Record the vendor\'s confirmation that it is fixed in Reports, or use another vehicle.',
    )
  }
}
