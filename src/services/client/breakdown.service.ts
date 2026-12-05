import { pool } from '../../lib/database.js'
import { logEvent } from '../../lib/log-event.js'
import { bookingRef } from '../../lib/booking-ref.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { PAUSE_STAFF_ROLES } from './pause.service.js'
import type { DriverActor } from './booking.service.js'
import { isVehicleIncident } from '../../types/driver/report.types.js'

/**
 * A breakdown (or an accident) the driver reports while the delivery is on the
 * road, waiting for the office. `breakdown_kind` says which. The delivery is NOT paused for them: only the Company
 * Administrator and the Operations Manager pause (and a pause tells the client),
 * so the office decides — pause it (one tap, note pre-filled), or confirm the
 * truck is moving again. Until then the booking carries
 * `breakdown_reported_at`, the office is reminded every 15 minutes
 * (breakdown.scheduler.ts), and the client gets no automatic "running late"
 * notice (delay.scheduler.ts skips it).
 *
 * The office's own "Vehicle breakdown" or "Accident" pause files its report with the delivery
 * already paused, so it never lands here.
 */

/**
 * A driver report the trip can't continue from, which waits for the office's
 * decision (user 2026-12-06, fix 2B: whatever the category, the driver's answer
 * decides).
 *   breakdown / accident        unanswered counts as can't, on the safe side
 *                               (an old app, a quick alert filled in later)
 *   health / security threat    only an explicit "No"
 *   unclassified quick alert    not until it has a type (the SOS desk has it)
 * A report the trip CAN continue from leaves the booking alone ("Driver
 * Reported" sub-tag only). Only breakdowns and accidents hold the vehicle.
 */
export function isBlockingBreakdown(report: { incident_type?: string | null; trip_can_continue?: boolean | null }): boolean {
  if (isVehicleIncident(report.incident_type)) return report.trip_can_continue !== true
  return !!report.incident_type && report.trip_can_continue === false
}

const KIND_WORD: Record<string, string> = {
  vehicle_breakdown: 'Breakdown',
  accident:          'Accident',
  health_emergency:  'Health emergency',
  security_threat:   'Security threat',
}
const KINDS = Object.keys(KIND_WORD)

/**
 * Flag the booking as waiting for the office. Only while in transit and not
 * paused; the first report wins (a second report of the same breakdown doesn't
 * restart the reminders). Best effort: never fails the report.
 */
export async function flagBreakdown(report: {
  booking_id?: string | null; report_id: string; description?: string | null; incident_type?: string | null
}): Promise<void> {
  if (!report.booking_id) return
  // Which it was, so the booking says what happened; first report wins, like the rest.
  const kind = report.incident_type && KINDS.includes(report.incident_type) ? report.incident_type : 'vehicle_breakdown'
  try {
    await pool.query(
      `UPDATE bookings
          SET breakdown_kind        = CASE WHEN breakdown_reported_at IS NULL THEN $4 ELSE breakdown_kind END,
              breakdown_reported_at = COALESCE(breakdown_reported_at, now()),
              breakdown_report_id   = COALESCE(breakdown_report_id, $2),
              breakdown_note        = COALESCE(breakdown_note, $3),
              updated_at            = now()
        WHERE booking_id = $1 AND status = 'in_transit' AND paused_at IS NULL`,
      [report.booking_id, report.report_id, report.description?.slice(0, 500) ?? null, kind],
    )
  } catch (err) {
    console.error('[breakdown] could not flag the booking', report.booking_id, err)
  }
}

/** The office decided (paused it, or the truck is moving) or the delivery ended. */
export async function clearBreakdown(bookingId: string): Promise<void> {
  await pool.query(
    `UPDATE bookings
        SET breakdown_reported_at = NULL, breakdown_report_id = NULL, breakdown_kind = NULL,
            breakdown_note = NULL, breakdown_reminded_at = NULL, updated_at = now()
      WHERE booking_id = $1 AND breakdown_reported_at IS NOT NULL`,
    [bookingId],
  )
}

/**
 * "Truck is moving again": the breakdown was fixed on the spot (or the report
 * was wrong). Stops the reminders; the vehicle stays Under Maintenance, if it
 * was put there, until the Fleet Manager inspects it.
 */
export async function dismissBreakdownService(bookingId: string, note: string, actor: DriverActor) {
  if (!actor.role || !PAUSE_STAFF_ROLES.includes(actor.role)) {
    throw new Error('You are not allowed to handle this breakdown')
  }
  const text = note.trim()
  if (text.length < 3) throw new Error('Say what happened to the breakdown')

  const booking = await BookingModel.findById(bookingId)
  if (!booking) throw new Error(`Booking with ID ${bookingId} not found`)
  if (!(booking as { breakdown_reported_at?: string | null }).breakdown_reported_at) return booking

  await clearBreakdown(bookingId)
  logEvent({
    user_id:     actor.userId,
    log_type:    'booking',
    action:      'breakdown_dismissed',
    description: `${breakdownKindWord(booking)} on booking ${bookingRef(booking)} handled without a pause (trip continuing): ${text}`,
  })
  return (await BookingModel.findById(bookingId)) ?? booking
}

/** What flagged the booking, in words ("Accident"); a flag older than the column reads as a breakdown. */
export function breakdownKindWord(booking: unknown): string {
  return KIND_WORD[(booking as { breakdown_kind?: string | null }).breakdown_kind ?? ''] ?? 'Breakdown'
}
