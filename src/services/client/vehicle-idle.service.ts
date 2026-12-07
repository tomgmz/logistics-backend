import { pool } from '../../lib/database.js'
import { logEvent } from '../../lib/log-event.js'
import { bookingRef } from '../../lib/booking-ref.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { PAUSE_STAFF_ROLES } from './pause.service.js'
import type { DriverActor } from './booking.service.js'

/**
 * The office called the driver about a Not moving or No location mark
 * (vehicle-idle.scheduler.ts) and marks it Checked, with what they found
 * (fuel, lunch, coding hours, phone charging…). Stops the reminders for this
 * stop or silence only: the mark itself stays until the truck moves or the
 * phone reports again, and the next stop starts fresh. The note goes to the
 * audit log, never onto the booking, so a client read can't carry it.
 */
export type IdleKind = 'not_moving' | 'no_location'

const COLUMNS: Record<IdleKind, { since: string; checked: string; word: string }> = {
  not_moving:  { since: 'stopped_since',     checked: 'stopped_checked_at',     word: 'Not moving' },
  no_location: { since: 'no_location_since', checked: 'no_location_checked_at', word: 'No location' },
}

export async function checkVehicleIdleService(bookingId: string, kind: IdleKind, note: string, actor: DriverActor) {
  if (!actor.role || !PAUSE_STAFF_ROLES.includes(actor.role)) {
    throw new Error('You are not allowed to check this delivery')
  }
  const c = COLUMNS[kind]
  if (!c) throw new Error('Say which mark you checked')
  const text = note.trim()
  if (text.length < 3) throw new Error('Say what the driver told you')

  const booking = await BookingModel.findById(bookingId)
  if (!booking) throw new Error(`Booking with ID ${bookingId} not found`)

  // Only a mark still in force and not checked yet; a truck that moved in
  // between has nothing left to check, which is not an error.
  const { rowCount } = await pool.query(
    `UPDATE bookings SET ${c.checked} = now(), updated_at = now()
      WHERE booking_id = $1 AND ${c.since} IS NOT NULL AND ${c.checked} IS NULL`,
    [bookingId],
  )
  if (rowCount) {
    logEvent({
      user_id:     actor.userId,
      log_type:    'booking',
      action:      kind === 'not_moving' ? 'not_moving_checked' : 'no_location_checked',
      description: `${c.word} on booking ${bookingRef(booking)} checked with the driver: ${text}`,
    })
  }
  return (await BookingModel.findById(bookingId)) ?? booking
}
