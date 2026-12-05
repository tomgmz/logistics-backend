import ReportModel from '../../models/driver/report.model.js'
import * as notificationModel from '../../models/notification/notification.model.js'
import * as push from '../messaging/push.service.js'
import { broadcast } from '../../lib/realtime.js'
import { logEvent } from '../../lib/log-event.js'
import { holdVehicleForBreakdown, isBreakdownHold } from '../admin/vehicle-breakdown.service.js'
import { flagBreakdown, isBlockingBreakdown } from '../client/breakdown.service.js'
import { clearanceFor, needsClearance, normPlate } from './report-clearance.service.js'
import { pool } from '../../lib/database.js'
import { supabase } from '../../lib/supabase.js'
import { maskId } from '../../lib/masked-id.js'
import {
  isVehicleIncident,
  VEHICLE_INCIDENTS,
  type DriverReport,
  type CreateDriverReportInput,
  type ReportStatus,
  type ReportScope,
  type IncidentType,
} from '../../types/driver/report.types.js'
import type { CreateNotificationInput, NotificationRow } from '../../types/notification.types.js'

/**
 * Driver reports — the "Reports" module in the driver app.
 *
 * Two gestures, one record. The quick alert is sent after a single Yes/No, is
 * followed by a phone call to the desk, and may carry nothing but a position; the detailed form is the same row with
 * everything the driver had time to type. Keeping them together means operations
 * reads one queue, and a driver who sends the alert first can open it again and
 * add the detail rather than filing a second, duplicate report.
 *
 * Everything here notifies. A report nobody sees is worse than no report at all:
 * the driver believes help is coming.
 */

/**
 * Who gets told. The desk (Company Administrator, Operations Manager) hears
 * about everything; the fleet manager only about the vehicle — a breakdown or
 * an accident. An unclassified alert reaches fleet once the desk classifies it.
 */
const DESK_ROLES  = ['operations_manager', 'admin']
const FLEET_ROLES = ['fleet_manager']

function responderRolesFor(report: Pick<DriverReport, 'incident_type'>): string[] {
  return isVehicleIncident(report.incident_type) ? [...DESK_ROLES, ...FLEET_ROLES] : DESK_ROLES
}

/** Where each responder's tap lands — their own Reports page. */
function reportUrlForRole(role: string, reportId: string): string {
  // The address carries the masked code, never the raw id (2026-11-28).
  const id = encodeURIComponent(maskId('report', reportId))
  switch (role) {
    case 'operations_manager': return `/operations_admin/reports?report=${id}`
    case 'fleet_manager':      return `/fleet_admin/reports?report=${id}`
    default:                   return `/admin/reports?report=${id}`
  }
}

const INCIDENT_LABEL: Record<IncidentType, string> = {
  accident:         'Accident',
  vehicle_breakdown: 'Vehicle breakdown',
  health_emergency: 'Health emergency',
  security_threat:  'Security threat',
}

/** A quick alert sent without picking a tile is still an emergency. */
export function incidentLabel(type: IncidentType | null): string {
  return type ? INCIDENT_LABEL[type] : 'Unspecified emergency'
}

/* ── Raising one ──────────────────────────────────────────────────────────── */

export interface ReportActor {
  userId?: string | null
  role?:   string | null
}

/**
 * File a report and tell the people who can act on it.
 *
 * The vehicle is resolved from the booking when the caller didn't name one: the
 * driver app knows which delivery it is on, and asking a driver in an emergency
 * to identify their own truck by id is the kind of friction that turns a report
 * into no report.
 */
export async function createReportService(
  driverId: string,
  input: CreateDriverReportInput,
  actor: ReportActor,
): Promise<DriverReport> {
  // A detailed report is a form, and the form's own required fields are the
  // incident type and a description. The quick alert is deliberately exempt —
  // that is the entire point of it.
  if (input.source === 'detailed') {
    if (!input.incident_type) throw new Error('Choose the type of incident')
    if (!input.description?.trim()) throw new Error('Describe what happened')
    // Marked required on the form; the app never checked it (2026-11-21), so
    // reports went in with no answer. It decides whether the vehicle is held.
    if (typeof input.trip_can_continue !== 'boolean') throw new Error('Choose the answer to "Can the trip continue?"')
  }

  const truckId = input.truck_id ?? (input.booking_id ? await truckOnBooking(input.booking_id) : null)
  // No fleet vehicle: remember the vendor's, so a later replacement (a new plate
  // on the booking) can be told apart from the vehicle this report is about.
  const vendorPlate = !truckId && input.booking_id ? await vendorPlateOnBooking(input.booking_id) : null

  const report = await ReportModel.create(driverId, { ...input, truck_id: truckId }, { vendor_vehicle_plate: vendorPlate })

  logEvent({
    user_id:     actor.userId,
    log_type:    'vehicle_activity',
    action:      input.source === 'quick' ? 'driver_quick_alert' : 'driver_report_filed',
    description:
      `Driver raised a ${input.source === 'quick' ? 'QUICK ALERT' : 'report'}: ${incidentLabel(report.incident_type)}` +
      (report.sub_type ? ` (${report.sub_type})` : '') +
      (report.trip_can_continue === false ? ' — the trip CANNOT continue' : ''),
  })

  void notifyResponders(report)
  // A breakdown or an accident the trip can't continue from waits for the
  // office's decision (the delivery is flagged, not paused) and puts the
  // vehicle Under Maintenance.
  if (isBlockingBreakdown(report)) void flagBreakdown(report)
  if (isBreakdownHold(report)) {
    void holdVehicleForBreakdown({
      truckId: report.truck_id!, bookingId: report.booking_id ?? null, reportId: report.report_id,
      note: report.description ?? null, actorId: actor.userId ?? null, kind: report.incident_type,
    })
  }

  return report
}

/**
 * The number a driver's quick alert dials. Only a role and a phone go back —
 * the driver is told "Operations", never a staff member's name.
 *
 * Never throws: the alert is the thing that must land, and a failed lookup just
 * means the phone falls back to the number it cached last time.
 */
export async function getEmergencyContactService(): Promise<{ role: string; phone: string } | null> {
  try {
    return await ReportModel.findOnDutyContact()
  } catch (e: any) {
    console.warn('[reports] could not resolve the on-duty contact', e?.message)
    return null
  }
}

/** The vendor-supplied vehicle's plate on this booking, or null when it isn't vendor-supplied. */
async function vendorPlateOnBooking(bookingId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('deliveries')
    .select('is_vendor_supplied, vendor_vehicle_plate')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    // A report must never fail because we could not name the vehicle.
    console.warn('[reports] could not resolve the vendor vehicle for booking', bookingId, error.message)
    return null
  }
  const row = data as { is_vendor_supplied?: boolean | null; vendor_vehicle_plate?: string | null } | null
  const plate = row?.is_vendor_supplied ? row.vendor_vehicle_plate?.trim().toUpperCase() : null
  return plate ? plate.slice(0, 30) : null
}

/** Which truck is out on this booking right now. Null when nothing is assigned. */
async function truckOnBooking(bookingId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('truck_assignments')
    .select('truck_id')
    .eq('booking_id', bookingId)
    .order('assigned_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    // A report must never fail because we could not name the vehicle.
    console.warn('[reports] could not resolve truck for booking', bookingId, error.message)
    return null
  }
  return (data as any)?.truck_id ?? null
}

/**
 * Fan the report out to whoever can respond — in-app row, realtime push into
 * their open dashboard, and a device push.
 *
 * Best effort and never thrown into the caller's path: the report is already
 * saved, and failing the driver's request because a push token expired would
 * lose the very thing we are trying not to lose.
 */
async function notifyResponders(
  report: DriverReport,
  roles: string[] = responderRolesFor(report),
): Promise<void> {
  try {
    const recipients = await notificationModel.resolveRecipientsByRoles(roles)
    if (recipients.length === 0) return

    // A quick alert, or anything that stops the truck, is an emergency; a
    // detailed report the trip survives is information. They are separate types
    // so a dashboard can sort them and a phone can ring differently for them.
    const urgent = report.source === 'quick' || report.trip_can_continue === false
    const type   = urgent ? 'driver.emergency' : 'driver.report'

    const plate = report.trucks?.plate_number
    const title = urgent
      ? `EMERGENCY — ${incidentLabel(report.incident_type)}${plate ? ` · ${plate}` : ''}`
      : `Driver report — ${incidentLabel(report.incident_type)}${plate ? ` · ${plate}` : ''}`

    const body = [
      report.sub_type,
      report.description?.trim(),
      report.trip_can_continue === false ? 'The trip cannot continue.' : null,
      report.address,
    ].filter(Boolean).join(' · ') || 'No further detail was given.'

    const data = {
      type,
      report_id:  report.report_id,
      booking_id: report.booking_id,
      source:     report.source,
      incident_type: report.incident_type,
      trip_can_continue: report.trip_can_continue,
      latitude:   report.latitude,
      longitude:  report.longitude,
    }

    const rows: CreateNotificationInput[] = recipients.map(({ user_id, role }) => ({
      user_id,
      type,
      title,
      body,
      booking_id: report.booking_id,
      data:       { ...data, action_url: reportUrlForRole(role, report.report_id) },
    }))

    const inserted = await notificationModel.insertMany(rows)

    void Promise.allSettled(
      inserted.map((row: NotificationRow) =>
        broadcast(`notifications:user:${row.user_id}`, 'new_notification', row),
      ),
    )

    void push.sendToUsers(recipients.map((r) => r.user_id), { title, body, data })
  } catch (err) {
    console.error('[reports] could not notify responders', report.report_id, err)
  }
}

/* ── Reading ──────────────────────────────────────────────────────────────── */

export function listDriverReportsService(driverId: string): Promise<DriverReport[]> {
  return ReportModel.findByDriverId(driverId)
}

export async function getReportService(
  reportId: string,
  driverId?: string | null,
  scope: ReportScope = 'all',
): Promise<DriverReport> {
  // Staff (no driverId) get the desk's view with driver and responder names.
  const report = driverId
    ? await ReportModel.findById(reportId)
    : await ReportModel.findByIdForStaff(reportId)
  if (!report) throw new Error('Report not found')

  // A driver reads only their own. `driverId` is null for staff callers, who
  // read every report — that is the whole purpose of the operations queue.
  if (driverId && report.driver_id !== driverId) throw new Error('Report not found')
  // The fleet manager's slice: a report outside it reads as absent, not as
  // forbidden, so an id can't be used to probe what else exists.
  if (scope === 'vehicle' && !isVehicleIncident(report.incident_type)) throw new Error('Report not found')

  return report
}

export function listAllReportsService(
  status?: ReportStatus | null,
  scope: ReportScope = 'all',
): Promise<DriverReport[]> {
  return ReportModel.findAll(status, scope)
}

/** Open breakdown/accident reports, for the fleet's Maintenance tab. */
export function listOpenVehicleReportsService(): Promise<DriverReport[]> {
  return ReportModel.findOpenVehicleReports()
}

/* ── Enriching a quick alert ──────────────────────────────────────────────── */

/**
 * Add detail to a report the driver already sent.
 *
 * The quick alert exists so a driver in trouble does not have to fill in a form
 * first. This is how the form gets filled in afterwards — same row, so the
 * responders watching it see it grow rather than getting a second alert.
 * Only fields the driver actually supplied are written.
 */
export async function enrichReportService(
  reportId: string,
  driverId: string,
  input: Partial<CreateDriverReportInput>,
): Promise<DriverReport> {
  const report = await getReportService(reportId, driverId)

  const patch: Record<string, unknown> = {}
  if (input.incident_type !== undefined) patch.incident_type = input.incident_type
  if (input.sub_type      !== undefined) patch.sub_type      = input.sub_type
  if (input.description   !== undefined) patch.description   = input.description
  if (input.address       !== undefined) patch.address       = input.address
  if (input.trip_can_continue !== undefined) patch.trip_can_continue = input.trip_can_continue

  // Photos and videos ACCUMULATE. A driver adding a second picture is adding to
  // the evidence, not replacing what they sent under a countdown.
  if (input.photo_urls?.length) {
    patch.photo_urls = [...(report.photo_urls ?? []), ...input.photo_urls]
  }
  if (input.video_urls?.length) {
    patch.video_urls = [...(report.video_urls ?? []), ...input.video_urls]
  }
  if (input.blowbagets_items) {
    patch.blowbagets_check = { items: input.blowbagets_items, checked_at: new Date().toISOString() }
  }

  if (Object.keys(patch).length === 0) return report

  // A quick alert that has been filled in is no longer a bare alert.
  if (report.source === 'quick' && (patch.description || patch.incident_type)) {
    patch.source = 'detailed'
    // Same rule as a detailed report sent in one go.
    const answer = patch.trip_can_continue !== undefined ? patch.trip_can_continue : report.trip_can_continue
    if (typeof answer !== 'boolean') throw new Error('Choose the answer to "Can the trip continue?"')
  }

  const updated = await ReportModel.update(reportId, patch as Partial<DriverReport>)

  // Filled in afterwards as a breakdown or an accident the trip can't continue
  // from (a quick alert becoming a detailed report): the vehicle goes on hold now.
  if (isBlockingBreakdown(updated) && !isBlockingBreakdown(report)) void flagBreakdown(updated)
  if (isBreakdownHold(updated) && !isBreakdownHold(report)) {
    void holdVehicleForBreakdown({
      truckId: updated.truck_id!, bookingId: updated.booking_id ?? null, reportId: updated.report_id,
      note: updated.description ?? null, actorId: null, kind: updated.incident_type,
    })
  }

  // The driver's own detail turned it into a vehicle report: fleet was not told
  // at the time, so tell them now.
  if (!isVehicleIncident(report.incident_type) && isVehicleIncident(updated.incident_type)) {
    void notifyResponders(updated, FLEET_ROLES)
  }

  return updated
}

/* ── Classifying an unspecified alert ─────────────────────────────────────── */

/**
 * The desk names what an "Unspecified Emergency" actually was. Only a report
 * with no incident type can be classified — a type the driver picked is their
 * account of it and is not overwritten. Classifying it as a breakdown or an
 * accident is what brings it into the fleet manager's view, so they are
 * notified at that moment.
 */
export async function classifyReportService(
  reportId: string,
  incidentType: IncidentType,
  actor: ReportActor,
): Promise<DriverReport> {
  const report = await getReportService(reportId)
  if (report.incident_type) throw new Error('This report is already classified')

  await ReportModel.update(reportId, { incident_type: incidentType } as Partial<DriverReport>)
  const updated = (await ReportModel.findByIdForStaff(reportId))!

  logEvent({
    user_id:     actor.userId,
    log_type:    'vehicle_activity',
    action:      'driver_report_classified',
    description: `Driver report ${reportId} classified as ${incidentLabel(incidentType)}`,
  })

  if (isVehicleIncident(incidentType)) void notifyResponders(updated, FLEET_ROLES)

  // Classified as a breakdown or an accident the trip can't continue from (an
  // SOS nobody answered counts as can't): same hold and flag as if the driver
  // had picked it. The report had no type before, so neither ran then. A report
  // already resolved is history: classifying it holds nothing.
  const live = updated.status !== 'resolved'
  if (live && isBlockingBreakdown(updated)) void flagBreakdown(updated)
  if (live && isBreakdownHold(updated)) {
    void holdVehicleForBreakdown({
      truckId: updated.truck_id!, bookingId: updated.booking_id ?? null, reportId: updated.report_id,
      note: updated.description ?? null, actorId: actor.userId ?? null, kind: updated.incident_type,
    })
  }

  return updated
}

/* ── Responding ───────────────────────────────────────────────────────────── */

/** Operations picks a report up, or closes it out. */
export async function setReportStatusService(
  reportId: string,
  status: Exclude<ReportStatus, 'reported'>,
  actor: ReportActor,
  resolutionNote?: string | null,
  scope: ReportScope = 'all',
): Promise<DriverReport> {
  const report = await getReportService(reportId, null, scope)
  const now    = new Date().toISOString()

  // A breakdown or accident report that stopped the trip closes only once its
  // vehicle is cleared: back in service, replaced, or (vendor) confirmed fixed.
  if (status === 'resolved') {
    const clearance = (await clearanceFor([report])).get(report.report_id)
    if (clearance?.blocked) throw new Error(`Cannot resolve this report: ${clearance.message}`)
  }

  const patch: Record<string, unknown> = { status }
  if (status === 'acknowledged') {
    patch.acknowledged_by = actor.userId ?? null
    patch.acknowledged_at = now
  } else {
    patch.resolved_by     = actor.userId ?? null
    patch.resolved_at     = now
    patch.resolution_note = resolutionNote ?? null
    // Resolving something nobody acknowledged still means somebody saw it.
    if (!report.acknowledged_at) {
      patch.acknowledged_by = actor.userId ?? null
      patch.acknowledged_at = now
    }
  }

  const updated = await ReportModel.update(reportId, patch as Partial<DriverReport>)

  logEvent({
    user_id:     actor.userId,
    log_type:    'vehicle_activity',
    action:      `driver_report_${status}`,
    description: `Driver report ${reportId} marked ${status}` + (resolutionNote ? `: ${resolutionNote}` : ''),
  })

  return updated
}

/* ── Vendor vehicle cleared ───────────────────────────────────────────────── */

/**
 * "Vendor confirmed the vehicle is fixed." A vendor's vehicle has no fleet
 * record for the Fleet Manager to inspect, so the office records the vendor's
 * word (what they said or sent) under its own name. It unlocks Resolve on the
 * report. Once recorded it stays: a second confirmation is refused rather than
 * overwriting who vouched for it.
 */
export async function confirmVendorFixService(
  reportId: string,
  note: string,
  actor: ReportActor,
): Promise<DriverReport & { also_confirmed: number }> {
  const report = await getReportService(reportId)
  if (report.truck_id || !report.vendor_vehicle_plate) {
    throw new Error('This report is not about a vendor-supplied vehicle')
  }
  if (!needsClearance(report)) throw new Error('This report has nothing to clear')
  if (report.vendor_fix_confirmed_at) throw new Error("The vendor's confirmation is already recorded")
  const text = note.trim()
  if (text.length < 3) throw new Error('Describe what the vendor confirmed')

  const confirmedAt = new Date().toISOString()
  const updated = await ReportModel.update(reportId, {
    vendor_fix_confirmed_at: confirmedAt,
    vendor_fix_confirmed_by: actor.userId ?? null,
    vendor_fix_note:         text.slice(0, 1000),
  } as Partial<DriverReport>)

  // The vendor's word is about the vehicle, not one report. A driver who filed
  // two reports about the same breakdown would otherwise leave End Pause, Resolve
  // and the plate check waiting on the other one (found by RPT-008, 2026-12-06),
  // the way a fleet vehicle back in service clears every report on it at once.
  const { rowCount } = await pool.query(
    `UPDATE driver_reports
        SET vendor_fix_confirmed_at = $1, vendor_fix_confirmed_by = $2, vendor_fix_note = $3, updated_at = now()
      WHERE report_id <> $4
        AND truck_id IS NULL
        AND status <> 'resolved'
        AND vendor_fix_confirmed_at IS NULL
        AND incident_type IN ('vehicle_breakdown', 'accident')
        AND trip_can_continue IS NOT TRUE
        AND upper(regexp_replace(COALESCE(vendor_vehicle_plate, ''), '[[:space:]-]', '', 'g')) = $5`,
    [confirmedAt, actor.userId ?? null, text.slice(0, 1000), reportId, normPlate(report.vendor_vehicle_plate)],
  )
  const also = rowCount ?? 0

  logEvent({
    user_id:     actor.userId,
    log_type:    'vehicle_activity',
    action:      'vendor_vehicle_fix_confirmed',
    description: `Vendor vehicle ${report.vendor_vehicle_plate} confirmed fixed for driver report ${reportId}` +
      (also ? ` and ${also} other open report${also === 1 ? '' : 's'} on the same vehicle` : '') + `: ${text}`,
  })
  return { ...updated, also_confirmed: also }
}

/* ── Back in service ──────────────────────────────────────────────────────── */

export interface HeldReportSummary {
  report_id:     string
  incident_type: string | null
  booking_ref:   string | null
  created_at:    string
}

/**
 * The open breakdown/accident reports that stopped a trip on this vehicle: what
 * the Fleet Manager is offered to resolve once the vehicle is back in service
 * (user 2026-12-06, fix 3B). The same reports End Pause waits on.
 */
export async function openHeldReportsForTruck(truckId: string): Promise<HeldReportSummary[]> {
  const { data, error } = await supabase
    .from('driver_reports')
    .select('report_id, incident_type, created_at, bookings ( reference_number )')
    .eq('truck_id', truckId)
    .neq('status', 'resolved')
    .in('incident_type', VEHICLE_INCIDENTS)
    .or('trip_can_continue.is.null,trip_can_continue.eq.false')
    .order('created_at', { ascending: true })
  if (error) {
    // The vehicle is back either way; the prompt is a convenience.
    console.warn('[reports] could not list held reports for truck', truckId, error.message)
    return []
  }
  return ((data ?? []) as Array<{ report_id: string; incident_type: string | null; created_at: string; bookings?: { reference_number: string | null } | { reference_number: string | null }[] | null }>)
    .map((r) => {
      const b = Array.isArray(r.bookings) ? r.bookings[0] : r.bookings
      return { report_id: r.report_id, incident_type: r.incident_type, booking_ref: b?.reference_number ?? null, created_at: r.created_at }
    })
}
