import { supabase } from '../../lib/supabase.js'
import {
  VEHICLE_INCIDENTS,
  type DriverReport,
  type CreateDriverReportInput,
  type ReportStatus,
  type ReportScope,
} from '../../types/driver/report.types.js'

/**
 * Incidents raised by a driver from the road.
 *
 * One table for both the quick alert and the detailed form — see the
 * 20260910010000_driver_reports migration for why they are the same row.
 */

const REPORT_WITH_RELATIONS_SELECT = `
  *,
  bookings ( booking_id, reference_number, origin ),
  trucks ( truck_id, plate_number, truck_models ( name, vehicle_type ) )
`

// What the staff side reads on top: who filed it, and which staff member picked
// it up / closed it. The actor names stay OUT of the driver's own reads — a
// driver is told "Our team", never a staff name (see record locks).
const STAFF_REPORT_SELECT = `
  ${REPORT_WITH_RELATIONS_SELECT},
  drivers ( driver_id, users ( first_name, last_name, phone ) ),
  acknowledger:users!acknowledged_by ( first_name, last_name ),
  resolver:users!resolved_by ( first_name, last_name )
`

async function create(
  driverId: string,
  input: CreateDriverReportInput,
  // Set by the server, never by the driver: the vendor vehicle on the booking.
  server: { vendor_vehicle_plate?: string | null } = {},
): Promise<DriverReport> {
  const { data, error } = await supabase
    .from('driver_reports')
    .insert({
      driver_id:  driverId,
      booking_id: input.booking_id ?? null,
      truck_id:   input.truck_id   ?? null,
      vendor_vehicle_plate: server.vendor_vehicle_plate ?? null,
      source:     input.source,

      incident_type: input.incident_type ?? null,
      sub_type:      input.sub_type      ?? null,
      description:   input.description   ?? null,

      photo_urls: input.photo_urls ?? [],
      video_urls: input.video_urls ?? [],

      latitude:   input.latitude   ?? null,
      longitude:  input.longitude  ?? null,
      accuracy_m: input.accuracy_m ?? null,
      address:    input.address    ?? null,
      speed_kmh:  input.speed_kmh  ?? null,

      // Stamped here rather than trusting a device clock: the check is evidence,
      // and a phone's time is the driver's to set.
      blowbagets_check: input.blowbagets_items
        ? { items: input.blowbagets_items, checked_at: new Date().toISOString() }
        : null,
      trip_can_continue: input.trip_can_continue ?? null,
    })
    .select(REPORT_WITH_RELATIONS_SELECT)
    .single()

  if (error) throw error
  return data as unknown as DriverReport
}

/** One driver's own reports, newest first — the list the mobile screen shows. */
async function findByDriverId(driverId: string): Promise<DriverReport[]> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select(REPORT_WITH_RELATIONS_SELECT)
    .eq('driver_id', driverId)
    .order('created_at', { ascending: false })

  if (error) throw error
  return (data ?? []) as unknown as DriverReport[]
}

async function findById(reportId: string): Promise<DriverReport | null> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select(REPORT_WITH_RELATIONS_SELECT)
    .eq('report_id', reportId)
    .maybeSingle()

  if (error) throw error
  return (data ?? null) as unknown as DriverReport | null
}

/** Operations' queue. `status` narrows it; omitted, it is everything. */
async function findAll(status?: ReportStatus | null, scope: ReportScope = 'all'): Promise<DriverReport[]> {
  let query = supabase
    .from('driver_reports')
    .select(STAFF_REPORT_SELECT)
    .order('created_at', { ascending: false })

  if (status) query = query.eq('status', status)
  // An IN on incident_type also drops NULLs — unclassified alerts stay out of
  // the fleet's view until someone on the desk classifies them.
  if (scope === 'vehicle') query = query.in('incident_type', VEHICLE_INCIDENTS)

  const { data, error } = await query
  if (error) throw error
  return (data ?? []) as unknown as DriverReport[]
}

/** Every report raised against one booking, oldest first, for its record. */
async function findByBookingId(bookingId: string): Promise<DriverReport[]> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select(STAFF_REPORT_SELECT)
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: true })

  if (error) throw error
  return (data ?? []) as unknown as DriverReport[]
}

/** One report as the staff desk reads it (with driver + actor names). */
async function findByIdForStaff(reportId: string): Promise<DriverReport | null> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select(STAFF_REPORT_SELECT)
    .eq('report_id', reportId)
    .maybeSingle()

  if (error) throw error
  return (data ?? null) as unknown as DriverReport | null
}

/**
 * Unresolved reports that are about the VEHICLE — a breakdown or an accident —
 * on a known truck. This is what puts a truck on the Maintenance tab even
 * while its status still says it is fine.
 */
async function findOpenVehicleReports(): Promise<DriverReport[]> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select(STAFF_REPORT_SELECT)
    .neq('status', 'resolved')
    .in('incident_type', VEHICLE_INCIDENTS)
    .not('truck_id', 'is', null)
    .order('created_at', { ascending: false })

  if (error) throw error
  return (data ?? []) as unknown as DriverReport[]
}

/**
 * Add to a report that already exists.
 *
 * This is what makes a quick alert worth keeping as one row: the driver sends
 * the bare alert first, then opens it again and fills in what happened. Only
 * the supplied fields are touched, so a later edit can't blank a photo the
 * first send carried.
 */
async function update(reportId: string, patch: Partial<DriverReport>): Promise<DriverReport> {
  const { data, error } = await supabase
    .from('driver_reports')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('report_id', reportId)
    .select(REPORT_WITH_RELATIONS_SELECT)
    .single()

  if (error) throw error
  return data as unknown as DriverReport
}

/**
 * Who a driver's quick alert phones: the Operations Manager on duty, else the
 * Company Administrator on duty.
 *
 * There is no shift roster, so "on duty" means the active account with a phone
 * number whose live session was used most recently. Someone signed in and
 * clicking around right now is the best guess at someone who will pick up.
 * Accounts with no live session still count, behind the ones that have one — a
 * number that might ring out beats no number at all.
 */
async function findOnDutyContact(): Promise<{ role: string; phone: string } | null> {
  for (const role of ['operations_manager', 'admin']) {
    const { data: users, error } = await supabase
      .from('users')
      .select('user_id, phone')
      .eq('role', role)
      .eq('status', 'active')
      .not('phone', 'is', null)
      .neq('phone', '')

    if (error) throw error
    const withPhone = (users ?? []) as { user_id: string; phone: string }[]
    if (withPhone.length === 0) continue

    const { data: sessions, error: sessionError } = await supabase
      .from('active_sessions')
      .select('user_id, last_active_at')
      .in('user_id', withPhone.map((u) => u.user_id))
      .gt('expires_at', new Date().toISOString())

    if (sessionError) throw sessionError

    const lastActive = new Map<string, number>()
    for (const s of (sessions ?? []) as { user_id: string; last_active_at: string | null }[]) {
      const at = s.last_active_at ? Date.parse(s.last_active_at) : 0
      if (at > (lastActive.get(s.user_id) ?? -1)) lastActive.set(s.user_id, at)
    }

    const pick = [...withPhone].sort(
      (a, b) => (lastActive.get(b.user_id) ?? -1) - (lastActive.get(a.user_id) ?? -1),
    )[0]
    return { role, phone: pick.phone.trim() }
  }
  return null
}

export default {
  create,
  findOnDutyContact,
  findByDriverId,
  findById,
  findAll,
  findByBookingId,
  findByIdForStaff,
  findOpenVehicleReports,
  update,
}
