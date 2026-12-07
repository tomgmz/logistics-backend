import * as model from '../../models/notification/notification.model.js'
import { formatDuration } from '../../lib/duration.js'
import * as push from '../messaging/push.service.js'
import { broadcast } from '../../lib/realtime.js'
import {
  CreateNotificationInput,
  NotificationRow,
  NotificationStage,
  NotificationType,
} from '../../types/notification.types.js'
import { BookingWithRelations } from '../../types/client/booking.types.js'
import { bookingRef, bookingUrlKey } from '../../lib/booking-ref.js'
import { formatManilaTimestamp, sendDeliveryConfirmEmail } from '../../lib/mailer.js'
import { logSystemError } from '../../lib/log-system.js'
import { MAX_RESUBMISSIONS } from '../../lib/resubmission.js'
import { rejectionFieldList } from '../../lib/rejection-fields.js'

// --- read-side pass-throughs ------------------------------------------------

export function listNotifications(userId: string, opts: { limit: number; before?: string | null }) {
  return model.listForUser(userId, opts)
}

export function pageNotifications(
  userId: string,
  opts: { page: number; limit: number; filter?: model.NotificationFilter | null },
) {
  return model.pageForUser(userId, opts)
}

export function getUnreadCount(userId: string) {
  return model.countUnread(userId)
}

// Whether a workflow stage is staffed (any active user with one of the roles).
export function hasActiveUsersWithRoles(roles: string[]) {
  return model.hasActiveUsersWithRoles(roles)
}

// Whether anyone can act on the GM approval stage — an active general manager
// or Company Administrator.
export async function hasGmApprovers(): Promise<boolean> {
  return (await model.resolveGmApprovers()).length > 0
}

// Whether this specific user may approve/reject on the GM stage.
export function isGmApprover(userId: string) {
  return model.isGmApprover(userId)
}

export function markRead(userId: string, notificationId: string) {
  return model.markRead(userId, notificationId)
}

export function markAllRead(userId: string) {
  return model.markAllRead(userId)
}

// --- stage configuration ----------------------------------------------------

interface StageConfig {
  type:  NotificationType
  // Roles that should be notified for staff stages. `admin` is the RBAC fallback
  // and is appended automatically, so it can be omitted here.
  roles?: string[]
  // For stages targeting the client, the assigned driver(s), or everyone who may
  // act on the GM approval stage (the general manager).
  audience?: 'client' | 'drivers' | 'gm_approvers'
  // Stages about a vehicle rather than an approval step deep-link the recipient
  // into Vehicle Management instead of Booking Management.
  target?: 'booking' | 'vehicle'
  // Send to `roles` only, without appending `admin`.
  noAdminFallback?: boolean
}

const STAGE_CONFIG: Record<NotificationStage, StageConfig> = {
  gm_pending:       { type: 'booking.gm_pending',       audience: 'gm_approvers' },
  // The client changed a booking still waiting for a decision: whoever may
  // decide it is told, so nobody approves it from what they read earlier.
  pending_changed:  { type: 'booking.pending_changed',  audience: 'gm_approvers' },
  // The client cancelled it before a decision: whoever would have decided it is
  // told, so nobody opens it to approve (informational, no action button).
  client_cancelled: { type: 'booking.client_cancelled', audience: 'gm_approvers' },
  rejected_gm:      { type: 'booking.rejected_gm',      audience: 'client' },
  rejected_admin:   { type: 'booking.rejected_admin',   audience: 'client' },
  // The other half of the decision: the client hears about an approval too, not
  // only about a rejection.
  approved_gm:      { type: 'booking.approved_gm',      audience: 'client' },
  approved_admin:   { type: 'booking.approved_admin',   audience: 'client' },
  ops_pending:      { type: 'booking.ops_pending',      roles: ['operations_manager'] },
  assigned:         { type: 'booking.assigned',         audience: 'drivers' },
  vehicle_assigned: { type: 'booking.vehicle_assigned', roles: ['fleet_manager'] },
  fleet_recheck:    { type: 'booking.fleet_recheck',    roles: ['fleet_manager'], target: 'vehicle' },
  // The driver confirmed the vehicle is back; its pass has expired and the Fleet
  // Manager (plus the Company Administrator, appended as always) must re-check it.
  vehicle_returned: { type: 'booking.vehicle_returned', roles: ['fleet_manager'], target: 'vehicle' },
  // The Fleet Manager pulled a vehicle that is on a live booking. Operations
  // (plus the Company Administrator) has to put another vehicle on it.
  vehicle_out_of_service: { type: 'booking.vehicle_out_of_service', roles: ['operations_manager'] },
  // Completion is the client's call once the driver is done.
  delivery_confirm:          { type: 'booking.delivery_confirm',          audience: 'client' },
  delivery_confirm_reminder: { type: 'booking.delivery_confirm_reminder', audience: 'client' },
  delivery_issue:            { type: 'booking.delivery_issue',            roles: ['operations_manager'] },
  delivery_issue_resolved:   { type: 'booking.delivery_issue_resolved',   audience: 'client' },
  // The office recorded an incident on the road and marked drop-offs failed.
  delivery_incident:         { type: 'booking.delivery_incident',         audience: 'client' },
  delivery_incident_staff:   { type: 'booking.delivery_incident_staff',   roles: ['operations_manager'] },
  // No drop-off was delivered: the booking ended Failed (user 2026-11-14).
  delivery_failed:           { type: 'booking.delivery_failed',           audience: 'client' },
  delivery_failed_staff:     { type: 'booking.delivery_failed_staff',     roles: ['operations_manager'] },
  // The office paused the delivery. The client is told the reason category
  // only; the note goes to the driver and the rest of the office.
  trip_paused:           { type: 'booking.trip_paused',           audience: 'client' },
  trip_paused_staff:     { type: 'booking.trip_paused_staff',     roles: ['operations_manager'] },
  trip_paused_by_staff:  { type: 'booking.trip_paused_by_staff',  audience: 'drivers' },
  trip_resumed:          { type: 'booking.trip_resumed',          audience: 'client' },
  trip_resumed_staff:    { type: 'booking.trip_resumed_staff',    roles: ['operations_manager'] },
  trip_resumed_by_staff: { type: 'booking.trip_resumed_by_staff', audience: 'drivers' },
  pause_continuation:        { type: 'booking.pause_continuation',        audience: 'client' },
  pause_continuation_driver: { type: 'booking.pause_continuation_driver', audience: 'drivers' },
  // pause-continuation.scheduler.ts: an hour before the continuation call time;
  // once that time has passed with the delivery still paused (repeated every
  // 30 min); a pause with no date (2 h in, then each morning); and the General
  // Manager once when either goes unanswered. The GM notice skips the admin
  // fallback: the Company Administrator already gets the office's own notices.
  pause_continuation_due:     { type: 'booking.pause_continuation_due',     audience: 'drivers' },
  pause_continuation_overdue: { type: 'booking.pause_continuation_overdue', roles: ['operations_manager'] },
  pause_no_date:              { type: 'booking.pause_no_date',              roles: ['operations_manager'] },
  pause_unresolved_gm:        { type: 'booking.pause_unresolved_gm',        roles: ['general_manager'], noAdminFallback: true },
  // The driver's "Ready to continue" (pause.service driverRequestResumeService),
  // its reminder while unanswered, and the office's "Not yet".
  pause_resume_requested:       { type: 'booking.pause_resume_requested',       roles: ['operations_manager'] },
  pause_resume_request_waiting: { type: 'booking.pause_resume_request_waiting', roles: ['operations_manager'] },
  pause_resume_declined:        { type: 'booking.pause_resume_declined',        audience: 'drivers' },
  // delay.scheduler.ts: the truck is not at the pick-up point by the client's pick-up time.
  delivery_delayed:       { type: 'booking.delivery_delayed',       audience: 'client' },
  delivery_delayed_staff: { type: 'booking.delivery_delayed_staff', roles: ['operations_manager'] },
  // The driver chose a different drop-off order ("Go here next"), with their reason.
  stop_order_changed:     { type: 'booking.stop_order_changed',     roles: ['operations_manager'] },
  // ...and that moves one of the client's drop-offs 30+ min later (stop-order-client-notice.ts).
  dropoff_order_later:    { type: 'booking.dropoff_order_later',    audience: 'client' },
  // breakdown.scheduler.ts: a driver-reported breakdown still has no decision.
  breakdown_unhandled:    { type: 'booking.breakdown_unhandled',    roles: ['operations_manager'] },
  // late-confirmation.service: the previous main driver's drop-off confirmation
  // arrived after a driver swap and failed the evidence check; the office
  // accepts or dismisses it. Reminded every 15 min (late-confirmation.scheduler).
  late_confirmation:           { type: 'booking.late_confirmation',           roles: ['operations_manager'] },
  late_confirmation_unhandled: { type: 'booking.late_confirmation_unhandled', roles: ['operations_manager'] },
  // The driver set off. Ops sees it live on the board; the client is told.
  delivery_started:      { type: 'booking.delivery_started',      audience: 'client' },
  // 3 hours and 1 hour before the driver's call time (driver-call.scheduler.ts).
  driver_call_reminder:  { type: 'booking.driver_call_reminder',  audience: 'drivers' },
  // late-start.scheduler.ts: still Assigned 15 min after the call time. The
  // drivers get one more push; the office (ops + Company Administrator) is told
  // and reminded every 30 min until it starts or gets a new call time.
  late_start_driver:     { type: 'booking.late_start_driver',     audience: 'drivers' },
  late_start_staff:      { type: 'booking.late_start_staff',      roles: ['operations_manager'] },
  // vehicle-idle.scheduler.ts: a truck on the road has not moved for 30 min
  // away from its stops, or its phone has sent no position for 30 min. Office
  // only, repeated every 30 min until it moves or someone marks it Checked.
  vehicle_not_moving_staff:  { type: 'booking.vehicle_not_moving_staff',  roles: ['operations_manager'] },
  vehicle_no_location_staff: { type: 'booking.vehicle_no_location_staff', roles: ['operations_manager'] },
  // start-delivery.service: the driver answered BLOWBAGETS Self "not fit to drive".
  driver_unfit_staff:    { type: 'booking.driver_unfit_staff',    roles: ['operations_manager'] },
  // proof-missing.scheduler.ts: a drop-off delivered without a photo and no
  // Proof of Delivery yet; each office morning until there is one.
  proof_missing_staff:   { type: 'booking.proof_missing_staff',   roles: ['operations_manager'] },
  // The office replaced the driver and/or vehicle of a delivery on the road. The
  // driver taken off is no longer on the crew, so they are named explicitly
  // (NotifyExtra.onlyUserIds); 'drivers' resolves to the crew now on it.
  crew_replaced_off:     { type: 'booking.crew_replaced_off',     audience: 'drivers' },
  crew_replaced_on:      { type: 'booking.crew_replaced_on',      audience: 'drivers' },
  crew_replaced_client:  { type: 'booking.crew_replaced_client',  audience: 'client' },
  crew_replaced_fleet:   { type: 'booking.crew_replaced_fleet',   roles: ['fleet_manager'], target: 'vehicle' },
}

// Route map per role so a notification tap lands on the right dashboard page.
const ROLE_PATHS: Record<string, string> = {
  general_manager:  '/general_manager/booking-management',
  operations_manager: '/operations_admin/booking-management',
  // No Booking Management for the Fleet Manager (2026-11-11): their booking
  // notices (e.g. vehicle assigned) open Vehicle Management.
  fleet_manager:      '/fleet_admin/vehicle-management',
  admin:            '/admin/booking-management',
  // Client rejection notifications open the booking in Transaction History (the
  // read view), not /client/booking which is the new-booking wizard.
  client:           '/client/history',
  driver:           '/driver/driver-assignment',
}

// Where a vehicle-centric notification lands. The fleet manager's BLOWBAGETS
// re-check is done in Vehicle Management, not on the booking.
const VEHICLE_PATHS: Record<string, string> = {
  fleet_manager: '/fleet_admin/vehicle-management',
  admin:         '/admin/vehicle-management',
}

// Deep-link a recipient to their own module page focused on the booking. The
// `?booking=` param carries the booking's masked code (lib/booking-ref bookingUrlKey),
// never the internal id; the web resolves it. Mobile clients route off
// `data.booking_id` directly. Roles fall back to the admin page.
function actionUrlForRole(
  role: string,
  booking: { booking_id: string; reference_number?: string | null },
  target: 'booking' | 'vehicle' = 'booking',
): string {
  const key = encodeURIComponent(bookingUrlKey(booking.reference_number, booking.booking_id))
  if (target === 'vehicle') {
    const base = VEHICLE_PATHS[role] ?? VEHICLE_PATHS.admin
    return `${base}?booking=${key}`
  }
  const base = ROLE_PATHS[role] ?? ROLE_PATHS.admin
  return `${base}?booking=${key}`
}

function bookingLabel(booking: BookingWithRelations): string {
  // Reference first, always. An address still beats a UUID in push copy, so it
  // keeps its place ahead of bookingRef()'s marked-id fallback.
  return booking.reference_number?.trim() || booking.origin || bookingRef(booking)
}

// What the client can do about a rejection, appended to both rejection messages.
// Resubmitting makes a new booking with a new number (user 2026-12-07).
const NEXT_STEP_AFTER_REJECTION = 'You can correct it and resubmit it as a new booking for another review, or cancel it.'

/** "Please correct: Pickup date and Documents. " or nothing. */
const toCorrect = (fields: readonly string[] | null | undefined) => {
  const list = rejectionFieldList(fields)
  return list ? `Please correct: ${list}. ` : ''
}
// After the third resubmission (MAX_RESUBMISSIONS) the rejection is final:
// nothing to resubmit or cancel (user 2026-11-30).
const nextStepAfterRejection = (booking: { resubmission_count?: number | null }) =>
  (booking.resubmission_count ?? 0) >= MAX_RESUBMISSIONS
    ? `It was already resubmitted ${MAX_RESUBMISSIONS} times, the most allowed, so this rejection is final. Make a new booking if you still need the delivery.`
    : NEXT_STEP_AFTER_REJECTION

/**
 * "3 hours", "1 hour", "2 hours 10 minutes", "25 minutes" for the driver call
 * reminder. The scheduler ticks every 5 minutes, so a reminder lands up to 5
 * minutes inside its mark: 176–180 min still reads "3 hours", 56–60 "1 hour".
 */
function callLeftLabel(minutesLeft: number | undefined): string {
  if (minutesLeft == null) return '1 hour'
  if (minutesLeft >= 175) return '3 hours'
  if (minutesLeft >= 55 && minutesLeft <= 60) return '1 hour'
  if (minutesLeft < 55) return `${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}`
  const h = Math.floor(minutesLeft / 60)
  const m = minutesLeft % 60
  const hours = `${h} hour${h === 1 ? '' : 's'}`
  return m === 0 ? hours : `${hours} ${m} minute${m === 1 ? '' : 's'}`
}

function copyFor(
  stage: NotificationStage,
  booking: BookingWithRelations,
  extra?: NotifyExtra,
): { title: string; body: string } {
  const label  = bookingLabel(booking)
  const reason = extra?.reason
  switch (stage) {
    case 'gm_pending':
      // A rejected booking the client corrected comes back through this stage too.
      return (booking.resubmission_count ?? 0) > 0
        ? { title: 'Resubmitted booking awaiting your approval', body: `Booking ${label} was resubmitted by the client${booking.resubmitted_from_reference ? ` in place of rejected booking ${booking.resubmitted_from_reference}` : ' after a rejection'}, and needs your approval.` }
        : { title: 'New booking awaiting your approval', body: `Booking ${label} was submitted by the client and needs your approval.` }
    case 'pending_changed':
      return { title: 'Booking changed by the client', body: `The client changed booking ${label} while it waits for your approval. Check the new details before you decide.` }
    case 'client_cancelled':
      return { title: 'Booking cancelled by the client', body: `The client cancelled booking ${label} before it was approved${reason ? `. Reason: ${reason}` : '.'} Nothing more is needed.` }
    case 'rejected_gm':
      return { title: 'Booking rejected', body: `Your booking ${label} was rejected by the General Manager${reason ? `: ${reason}` : '.'} ${toCorrect(extra?.fields)}${nextStepAfterRejection(booking)}` }
    // Turned down by the administrator directly, without going to the GM.
    case 'rejected_admin':
      return { title: 'Booking rejected', body: `Your booking ${label} was not approved${reason ? `: ${reason}` : '.'} ${toCorrect(extra?.fields)}${nextStepAfterRejection(booking)}` }
    // `reason` carries the approver's remarks, required on every approval.
    case 'approved_gm':
      return {
        title: 'Booking approved',
        body:  `Your booking ${label} was approved by the General Manager${reason ? `: ${reason}` : '.'} We will let you know once a vehicle and driver are assigned.`,
      }
    case 'approved_admin':
      return {
        title: 'Booking approved',
        body:  `Your booking ${label} was approved by the Company Administrator${reason ? `: ${reason}` : '.'} We will let you know once a vehicle and driver are assigned.`,
      }
    case 'ops_pending':
      return { title: 'Booking ready for assignment', body: `Booking ${label} was approved by the General Manager. Select a vehicle and driver.` }
    case 'assigned':
      return { title: 'New delivery assigned', body: `You have been assigned to booking ${label}.` }
    case 'vehicle_assigned':
      return {
        title: 'Vehicle assigned to a booking',
        body:  `${extra?.vehicleLabel ?? 'A vehicle'} was selected by the Operations Manager for booking ${label}.`,
      }
    case 'fleet_recheck':
      return {
        title: extra?.window === 'day_of' ? 'Re-check vehicle — dispatching today' : 'Re-check vehicle — dispatching tomorrow',
        body:  extra?.window === 'day_of'
          ? `Booking ${label} dispatches today. Run BLOWBAGETS on ${extra?.vehicleLabel ?? 'the assigned vehicle'} before it rolls out.`
          : `Booking ${label} dispatches tomorrow. Re-run BLOWBAGETS on ${extra?.vehicleLabel ?? 'the assigned vehicle'} so any fault can still be fixed.`,
      }
    case 'delivery_confirm':
      return {
        title: 'Delivery finished — please confirm',
        body:  `The driver has finished every drop-off for booking ${label}. Confirm it is complete, or report a problem. ` +
               'It completes automatically in 3 days if nothing is reported.',
      }
    case 'delivery_confirm_reminder':
      return {
        title: 'Booking completes tomorrow',
        body:  `Booking ${label} will be marked complete automatically tomorrow. Report a problem before then if something is wrong.`,
      }
    case 'delivery_issue':
      return {
        title: 'Client reported a problem with a delivery',
        body:  `The client reported a problem with booking ${label}${reason ? `: ${reason}` : '.'} ` +
               'It will not complete until you confirm it.',
      }
    case 'delivery_incident':
      return {
        title: 'A problem occurred on your delivery',
        body:  `There was a problem with booking ${label}${reason ? ` (${reason})` : ''}. Some drop-offs could not be delivered. Our office will contact you.`,
      }
    case 'delivery_incident_staff':
      return {
        title: 'Incident recorded on a delivery',
        body:  `Booking ${label}: ${reason ?? 'incident recorded'}. The affected drop-offs were marked failed.`,
      }
    case 'delivery_failed':
      return {
        title: 'Your delivery could not be completed',
        body:  `None of the drop-offs on booking ${label} could be delivered${reason ? ` (${reason})` : ''}. ` +
               'Our team will contact you about what happens next (redelivery, return of the goods or a claim).',
      }
    case 'delivery_failed_staff':
      return {
        title: 'Booking failed',
        body:  `No drop-off on booking ${label} was delivered${reason ? `: ${reason}` : ' (the driver marked every drop-off failed)'}. ` +
               'The booking ended Failed. Contact the client about redelivery, return of the goods or a claim.',
      }
    case 'delivery_issue_resolved':
      return {
        title: 'Your reported problem was resolved',
        // `reason` carries what staff did about it, required when resolving.
        body:  `The problem you reported on booking ${label} was marked resolved${reason ? `: ${reason}` : '.'} Confirm the booking is complete, ` +
               'or report a problem again if something is still wrong. It completes automatically in 3 days if nothing is reported.',
      }
    case 'vehicle_returned':
      return {
        title: 'Vehicle back — BLOWBAGETS re-check due',
        body:  `${extra?.vehicleLabel ?? 'The vehicle'} is back in the parking lot after booking ${label}. ` +
               'Record its return odometer; it cannot be assigned until that is in and it passes a new BLOWBAGETS inspection.',
      }
    case 'vehicle_out_of_service':
      return {
        title: 'Booking vehicle taken out of service',
        body:  extra?.onTheRoad
          ? `${extra?.vehicleLabel ?? 'The vehicle'} on booking ${label} was marked ${extra?.statusLabel ?? 'out of service'} while on the road. ` +
            'Decide whether to send a replacement vehicle.'
          : `${extra?.vehicleLabel ?? 'The vehicle'} on booking ${label} was marked ${extra?.statusLabel ?? 'out of service'}. ` +
            'Choose another vehicle before it is loaded.',
      }
    case 'trip_paused':
      return {
        title: 'Delivery paused',
        body:  `Your delivery ${label} is paused: ${extra?.pauseLabel ?? 'the truck had to stop'}. ` +
               'We will let you know as soon as it is moving again.',
      }
    case 'trip_paused_staff':
      return {
        title: `Delivery paused — ${extra?.pauseLabel ?? 'reason not given'}`,
        body:  `The office paused booking ${label}${reason ? `: ${reason}` : '.'}`,
      }
    case 'trip_paused_by_staff':
      return {
        title: `Delivery paused by the office — ${extra?.pauseLabel ?? 'reason not given'}`,
        body:  `Operations paused booking ${label}${reason ? `: ${reason}` : '.'} ` +
               'Wait until the office resumes it before continuing.',
      }
    case 'trip_resumed':
      return {
        title: 'Delivery moving again',
        body:  `Your delivery ${label} is on its way again.` +
               (extra?.newArrival ? ` New expected arrival: ${extra.newArrival}.` : ''),
      }
    case 'trip_resumed_staff':
      return {
        title: 'Delivery resumed',
        body:  `Booking ${label} is moving again` +
               (extra?.pausedFor ? ` after being paused for ${extra.pausedFor}.` : '.'),
      }
    case 'trip_resumed_by_staff':
      return {
        title: 'Your delivery was resumed by the office',
        body:  `Operations marked booking ${label} as moving again${reason ? `: ${reason}` : '.'}`,
      }
    case 'pause_continuation':
      return {
        title: 'New delivery date',
        body:  `Your paused delivery ${label} is expected to continue on ${extra?.continuationDate ?? 'a new date'}.` +
               (extra?.newArrival ? ` New expected arrival: ${extra.newArrival}.` : '') +
               ' We will let you know when it is moving again.',
      }
    case 'pause_continuation_due':
      return {
        title: 'Paused delivery continues soon',
        body:  `Booking ${label} continues today. Your call time is ${extra?.callTimeLabel ?? 'soon'}` +
               (extra?.minutesLeft ? ` (in ${formatDuration(extra.minutesLeft)})` : '') +
               '. Wait for the office to resume it before moving.',
      }
    case 'stop_order_changed':
      return {
        title: 'Driver changed the drop-off order',
        body:  `The driver on booking ${label} changed the drop-off order` +
               (extra?.tripNumber ? ` on trip ${extra.tripNumber}` : '') +
               `. Reason: ${reason ?? 'no reason given'}. The live arrival times follow the new order.`,
      }
    case 'dropoff_order_later':
      return {
        title: 'Your drop-off is later than planned',
        body:  `The driver on delivery ${label} changed the drop-off order` +
               (reason ? ` (${reason})` : '') +
               `. ${extra?.dropoffsLater ?? 'One of your drop-offs is now later'}. The live arrival time is on your tracking page.`,
      }
    case 'breakdown_unhandled': {
      const kind = extra?.incidentKind ?? 'vehicle_breakdown'
      const word = ({ accident: 'accident', health_emergency: 'health emergency', security_threat: 'security threat' } as Record<string, string>)[kind] ?? 'breakdown'
      const vehicle = kind === 'vehicle_breakdown' || kind === 'accident'
      return {
        title: `${word.charAt(0).toUpperCase()}${word.slice(1)} waiting for a decision`,
        body:  `The driver on booking ${label} reported ${word === 'accident' ? 'an' : 'a'} ${word} ${formatDuration(extra?.minutesLeft ?? 15)} ago and the trip can't continue. ` +
               (vehicle
                 ? `Pause the delivery for the ${word} (then replace the vehicle or set a continuation date), or confirm the truck is moving again.`
                 : 'Pause the delivery (then replace the driver or set a continuation date), or confirm the trip is continuing.'),
      }
    }
    case 'late_confirmation':
      return {
        title: 'Late confirmation to check',
        body:  `The previous main driver on booking ${label} sent a loading or drop-off confirmation that arrived after the drivers were changed. ` +
               `It was not recorded automatically${reason ? ` (${reason})` : ''}. Check the photo and location, then accept or dismiss it in Booking Management.`,
      }
    case 'late_confirmation_unhandled':
      return {
        title: 'Late confirmation still waiting',
        body:  `A late confirmation on booking ${label} has waited ${formatDuration(extra?.minutesLeft ?? 15)} for a decision. ` +
               'The delivery cannot finish until it is accepted, dismissed, or confirmed another way.',
      }
    case 'delivery_delayed':
      return {
        title: 'Your truck is running late',
        body:  `The truck for delivery ${label} has not reached your pick-up point by ${extra?.callTimeLabel ?? 'the pick-up time'}` +
               (extra?.minutesLeft ? ` (about ${formatDuration(extra.minutesLeft)} late)` : '') + '.' +
               (extra?.newArrival ? ` Now expected there at ${extra.newArrival}.` : ' We will update you as soon as we have a new time.'),
      }
    case 'delivery_delayed_staff':
      return {
        title: 'Truck late for pick-up',
        body:  `The truck for booking ${label} is not at the pick-up point by the client's pick-up time, ${extra?.callTimeLabel ?? 'already passed'}` +
               (extra?.minutesLeft ? ` (about ${formatDuration(extra.minutesLeft)} late)` : '') +
               (extra?.newArrival ? `. Now expected there at ${extra.newArrival}.` : '. The truck has no recent position.'),
      }
    case 'pause_continuation_overdue':
      return {
        title: 'Paused delivery not resumed',
        body:  `Booking ${label} was due to continue at ${extra?.callTimeLabel ?? 'its call time'} on ` +
               `${extra?.continuationDate ?? 'the set date'} but is still paused` +
               (extra?.minutesLeft ? ` (${formatDuration(extra.minutesLeft)} past)` : '') +
               '. The driver cannot confirm stops until it is resumed. Resume it or set a new date. ' +
               'You will be reminded every 30 minutes until then.',
      }
    case 'pause_no_date':
      return {
        title: 'Paused delivery has no continuation date',
        body:  `Booking ${label} has been paused for ${extra?.pausedFor ?? 'a while'}` +
               (extra?.pauseLabel ? ` (${extra.pauseLabel})` : '') +
               ' with no date set to continue. Resume it, or set the date and call time it continues, ' +
               'so the driver and the client know.',
      }
    case 'pause_resume_requested':
      return {
        title: 'Driver ready to continue',
        body:  `${extra?.driverName ?? 'The driver'} on paused booking ${label} says they are ready to continue` +
               (reason ? `: "${reason}"` : '.') +
               ' End the pause if it is safe, or answer "Not yet" with a reason, in Booking Management.',
      }
    case 'pause_resume_request_waiting':
      return {
        title: 'Driver still waiting to continue',
        body:  `The driver on paused booking ${label} asked to continue ${formatDuration(extra?.minutesLeft ?? 15)} ago and has had no answer. ` +
               'End the pause, or answer "Not yet" with a reason.',
      }
    case 'pause_resume_declined':
      return {
        title: 'Not yet: stay paused',
        body:  `The office answered your request to continue booking ${label}${reason ? `: ${reason}` : '.'} ` +
               'Wait until they resume it. You can ask again if things change.',
      }
    case 'pause_unresolved_gm':
      if (extra?.driverAsked) {
        return {
          title: 'Paused delivery needs attention',
          body:  `The driver on paused booking ${label} asked to continue ${formatDuration(extra?.minutesLeft ?? 60)} ago and has had no answer. ` +
                 'Operations has been reminded. Ask them to resume it or answer the driver.',
        }
      }
      return {
        title: 'Paused delivery needs attention',
        body:  extra?.continuationDate
          ? `Booking ${label} was due to continue at ${extra?.callTimeLabel ?? 'its call time'} on ${extra.continuationDate} ` +
            `and is still paused${extra?.minutesLeft ? ` ${formatDuration(extra.minutesLeft)} later` : ''}. ` +
            'Operations has been reminded. Ask them to resume it or set a new date.'
          : `Booking ${label} has been paused for ${extra?.pausedFor ?? 'a day'}` +
            (extra?.pauseLabel ? ` (${extra.pauseLabel})` : '') +
            ' with no date set to continue. Operations has been reminded. Ask them to resume it or set a date.',
      }
    case 'pause_continuation_driver':
      return {
        title: 'Delivery continues on a new date',
        body:  `Booking ${label} continues on ${extra?.continuationDate ?? 'a new date'}. ` +
               `Your call time is ${extra?.callTimeLabel ?? 'to be confirmed'}. Wait for the office to resume it before moving.`,
      }
    case 'crew_replaced_off':
      return {
        title: 'You were taken off a delivery',
        body:  `The office handed booking ${label} to another ${extra?.swapped ?? 'driver'}${reason ? `: ${reason}` : '.'} ` +
               'You no longer need to continue it.',
      }
    case 'crew_replaced_on':
      return {
        title: `Continue delivery ${label}`,
        body:  extra?.transfer
          ? `Booking ${label} is yours to finish. First move the load from ${extra?.vehicleLabel ?? 'the old vehicle'} to your vehicle and confirm it with a photo, then continue to the remaining drop-offs.`
          : `Booking ${label} is yours to finish. Continue from where it stopped.`,
      }
    case 'crew_replaced_client':
      return {
        title: 'Your delivery continues',
        body:  `Your delivery ${label} continues with a new ${extra?.swapped ?? 'driver'}. We will keep you posted on the arrival time.`,
      }
    case 'crew_replaced_fleet':
      return {
        title: 'Vehicle replaced on the road',
        body:  `${extra?.vehicleLabel ?? 'A vehicle'} was replaced on booking ${label}${reason ? `: ${reason}` : '.'} ` +
               'It is no longer on the booking — set its status once it has been recovered or checked.',
      }
    case 'delivery_started':
      return {
        title: 'Your delivery is on its way',
        body:  `The driver has started booking ${label} and is heading to the pickup point. You can follow the truck live.`,
      }
    case 'driver_call_reminder':
      return {
        title: extra?.byPickupTime
          ? `Pick-up in ${callLeftLabel(extra?.minutesLeft)}`
          : `Call time in ${callLeftLabel(extra?.minutesLeft)}`,
        body:  extra?.byPickupTime
          ? `The truck for booking ${label} must be at the pickup point` +
            `${booking.origin ? ` (${booking.origin})` : ''} by the client's pick-up time, ` +
            `${extra?.callTimeLabel ?? 'today'}. No leave time has been set yet: leave early enough ` +
            'to be there on time, or ask the office. You can start earlier if you are ready.'
          : `Leave for the pickup point for booking ${label} at ${extra?.callTimeLabel ?? 'your call time'}` +
               `${booking.origin ? ` (${booking.origin})` : ''}` +
               (extra?.pickupTimeLabel ? ` so you are there by the client's pick-up time, ${extra.pickupTimeLabel}` : '') +
               '. You can start earlier if you are ready.',
      }
    case 'late_start_driver':
      return {
        title: 'Your delivery has not started',
        body:  `Your call time for booking ${label} was ${extra?.callTimeLabel ?? 'earlier'}` +
               (extra?.pickupTimeLabel ? ` and the client expects the truck at the pickup point by ${extra.pickupTimeLabel}` : '') +
               '. Start the delivery in the app, or tell the office if something is holding you up.',
      }
    case 'proof_missing_staff': {
      // Drop-offs (2026-11-27) and pickups (2026-12-01) recorded without a photo.
      const n = extra?.dropoffCount ?? (extra?.pickupCount ? 0 : 1)
      const p = extra?.pickupCount ?? 0
      const parts: string[] = []
      if (n > 0) parts.push(n === 1 ? 'a drop-off' : `${n} drop-offs`)
      if (p > 0) parts.push(p === 1 ? 'a pickup' : `${p} pickups`)
      const several = n + p > 1
      const what = parts.join(' and ')
      const upload = [
        n > 0 ? 'the signed delivery receipt as a Proof of Delivery for each drop-off' : null,
        p > 0 ? 'the signed loading slip as a Proof of Pickup for each pickup' : null,
      ].filter(Boolean).join(', and ')
      return {
        title: n > 0 && p > 0 ? 'Proof missing' : p > 0 ? 'Proof of pickup missing' : 'Proof of delivery missing',
        body:  `Booking ${label}: ${what.charAt(0).toUpperCase()}${what.slice(1)} ${several ? 'were' : 'was'} recorded without a photo and ${several ? 'have' : 'has'} no proof on file. ` +
               `Upload ${upload}; the client sees it at once. ` +
               'You will be reminded each office morning until it is uploaded.',
      }
    }
    case 'driver_unfit_staff':
      return {
        title: 'Driver not fit to drive',
        body:  `${extra?.driverName ?? 'The driver'} said they are not fit to drive booking ${label} ` +
               '(BLOWBAGETS Self check at Start Navigation), so the delivery did not start. ' +
               'Call the driver and replace them if needed.',
      }
    case 'late_start_staff':
      return {
        title: extra?.repeat ? 'Delivery still not started' : 'Delivery not started',
        body:  `Booking ${label} was due to start at ${extra?.callTimeLabel ?? 'its call time'} and is still Assigned` +
               (extra?.minutesLeft ? ` (${formatDuration(extra.minutesLeft)} past)` : '') +
               (extra?.pickupTimeLabel ? `. The client's pick-up time is ${extra.pickupTimeLabel}` : '') +
               '. Call the driver, set a new call time, or replace the driver or vehicle. ' +
               'You will be reminded every 30 minutes until it starts.',
      }
    case 'vehicle_not_moving_staff':
      return {
        title: extra?.repeat ? 'Truck still not moving' : 'Truck not moving',
        body:  `The truck on booking ${label} has not moved since ${extra?.callTimeLabel ?? 'earlier'}` +
               (extra?.minutesLeft ? ` (${formatDuration(extra.minutesLeft)})` : '') +
               ', away from the pickup point and the drop-offs. Call the driver. ' +
               'Mark it Checked in the booking once you know why, or pause the delivery. ' +
               'You will be reminded every 30 minutes until it moves or is checked.',
      }
    case 'vehicle_no_location_staff':
      return {
        title: extra?.repeat ? 'Still no location from the truck' : 'No location from the truck',
        body:  `The driver's phone on booking ${label} has sent no location since ${extra?.callTimeLabel ?? 'earlier'}` +
               (extra?.minutesLeft ? ` (${formatDuration(extra.minutesLeft)})` : '') +
               ': a dead battery, no signal or the app closed. Call the driver. ' +
               'Mark it Checked in the booking once you have reached them. ' +
               'You will be reminded every 30 minutes until the phone reports again or it is checked.',
      }
  }
}

interface Recipient {
  user_id: string
  // The recipient's own role, used to deep-link them to their module page.
  role: string
}

async function resolveRecipients(stage: NotificationStage, booking: BookingWithRelations): Promise<Recipient[]> {
  const cfg = STAGE_CONFIG[stage]
  if (cfg.audience === 'client') {
    const uid = await model.resolveClientUserId(booking.client_id)
    return uid ? [{ user_id: uid, role: 'client' }] : []
  }
  if (cfg.audience === 'drivers') {
    const ids = await model.resolveDriverUserIds(booking.booking_id)
    return ids.map((user_id) => ({ user_id, role: 'driver' }))
  }
  if (cfg.audience === 'gm_approvers') {
    // The general manager, plus admins as the standing fallback.
    const approvers = await model.resolveGmApprovers()
    const admins    = await model.resolveRecipientsByRoles(['admin'])
    const byId      = new Map<string, Recipient>()
    for (const r of [...approvers, ...admins]) byId.set(r.user_id, r)
    return [...byId.values()]
  }
  // Staff stage: the responsible role plus admins (RBAC fallback). Roles are
  // kept per recipient so each lands on their own module page.
  const roles = cfg.noAdminFallback
    ? [...new Set(cfg.roles ?? [])]
    : [...new Set([...(cfg.roles ?? []), 'admin'])]
  return model.resolveRecipientsByRoles(roles)
}

export interface NotifyExtra {
  // Rejection remarks, surfaced to the client in the notification body.
  reason?:       string | null
  // The parts a rejection marked wrong (lib/rejection-fields.ts), named in the body.
  fields?:       readonly string[] | null
  // Plate/model of the vehicle a fleet notification is about.
  vehicleLabel?: string | null
  // The vehicle's plate and the driver who drove it, shown as their own fields
  // (first) in the notification's details. Set by the vehicle re-check stages.
  plateNumber?:  string | null
  driverName?:   string | null
  // Which re-check nudge this is, for the `fleet_recheck` stage.
  window?:       'day_before' | 'day_of'
  // For `vehicle_out_of_service`: the status in words, and whether the vehicle
  // had already left with the cargo.
  statusLabel?:  string
  onTheRoad?:    boolean
  // For the pause stages: the reason category in words, and how long it lasted.
  pauseLabel?:   string
  // For `breakdown_unhandled`: which report flagged the booking (bookings.breakdown_kind).
  incidentKind?: string | null
  // How long it has lasted ("3 hrs") — trip_resumed_staff, and the pause reminders.
  pausedFor?:    string
  // For `trip_resumed`: the new expected arrival window, when a pause moved it
  // by 30 minutes or more.
  newArrival?:   string
  /** Which run of a multi-trip booking (stop_order_changed). */
  tripNumber?:   number
  /** dropoff_order_later: "Drop-off 2 (EDSA …) about 40 min later, now around 3:10 PM; …". */
  dropoffsLater?: string
  // Send to exactly these users (all drivers) instead of the stage's audience —
  // e.g. a driver who was just taken off the booking and so isn't on its crew.
  onlyUserIds?:  string[]
  // For the crew-replacement stages: what changed ('driver', 'vehicle',
  // 'driver and vehicle'), and whether the load has to be moved across.
  swapped?:      string
  transfer?:     boolean
  // For `driver_call_reminder`: the call time as shown ("9:00 AM"), and the
  // minutes left when the reminder went out late (the time was set inside the hour).
  callTimeLabel?: string
  minutesLeft?:   number
  /** The client's pick-up time ("8:00 AM"), next to the driver's call time. */
  pickupTimeLabel?: string
  /** driver_call_reminder with no driver call time: counted down to the client's pick-up time. */
  byPickupTime?: boolean
  // For the pause-continuation stages: the day the delivery continues ("Oct 26, 2026").
  continuationDate?: string
  // pause_unresolved_gm: it is about a driver's unanswered "Ready to continue".
  driverAsked?: boolean
  // late_start_staff / vehicle_*_staff: a repeat of the office notice, not the first one.
  repeat?: boolean
  // proof_missing_staff: how many drop-offs still have no proof.
  dropoffCount?:  number
  // proof_missing_staff: how many pickups (runs) still have no proof (2026-12-01).
  pickupCount?:   number
}

/**
 * Fan out a workflow-stage notification: persist one row per recipient, push to
 * their devices, and broadcast a realtime event so open clients update live.
 * Best-effort — never throws into the caller's request path.
 */
export async function notifyStage(
  stage: NotificationStage,
  booking: BookingWithRelations,
  extra?: NotifyExtra,
): Promise<void> {
  // QA scripts that drive real services against the live database set this, so
  // a test run never pushes to real phones. Never set on a deployed server.
  if (process.env.SUPPRESS_NOTIFICATIONS === '1') return
  try {
    const recipients = extra?.onlyUserIds
      ? extra.onlyUserIds.map((user_id) => ({ user_id, role: 'driver' }))
      : await resolveRecipients(stage, booking)
    if (recipients.length === 0) return

    const cfg = STAGE_CONFIG[stage]
    const { title, body } = copyFor(stage, booking, extra)

    // Each recipient gets their own row + action_url so the tap deep-links them
    // to their own module page focused on this booking.
    const baseData = {
      // Ahead of the reference: the details list follows this order, and a
      // vehicle notification is acted on by plate and driver.
      ...(extra?.plateNumber ? { plate_number: extra.plateNumber } : {}),
      ...(extra?.driverName  ? { driver_name:  extra.driverName }  : {}),
      type:             cfg.type,
      stage,
      booking_id:       booking.booking_id,
      reference_number: booking.reference_number ?? null,
    }

    const rows: CreateNotificationInput[] = recipients.map(({ user_id, role }) => ({
      user_id,
      type:       cfg.type,
      title,
      body,
      booking_id: booking.booking_id,
      data:       { ...baseData, action_url: actionUrlForRole(role, booking, cfg.target) },
    }))

    const inserted = await model.insertMany(rows)

    // Realtime: notify each recipient's personal channel with their own row.
    void Promise.allSettled(
      inserted.map((row: NotificationRow) =>
        broadcast(`notifications:user:${row.user_id}`, 'new_notification', row),
      ),
    )

    // Push fan-out (web + Expo). Group by action_url so each recipient's push
    // carries the deep-link into their own module page.
    const byUrl = new Map<string, string[]>()
    for (const { user_id, role } of recipients) {
      const url = actionUrlForRole(role, booking, cfg.target)
      const list = byUrl.get(url)
      if (list) list.push(user_id)
      else byUrl.set(url, [user_id])
    }
    for (const [url, userIds] of byUrl) {
      void push.sendToUsers(userIds, {
        title,
        body,
        data: { ...baseData, action_url: url },
      })
    }
  } catch (err) {
    console.error('[notifications] notifyStage failed', stage, err)
  }
}

/**
 * Email the client that the driver is done and the booking needs their
 * confirmation — the email half of the `delivery_confirm` stage, so a client
 * who is not signed in still learns the auto-complete clock has started.
 * Best effort: a failed send is logged, never thrown into the driver's request.
 */
export async function emailDeliveryConfirm(
  booking: BookingWithRelations,
  autoCompleteDays: number,
): Promise<void> {
  try {
    const contact = await model.resolveClientContact(booking.client_id)
    if (!contact?.email) return

    // Sent right after markDelivered stamps delivered_at, so "now" is that moment
    // to within a second — the completion scheduler counts from the same instant.
    const completesAt = new Date(Date.now() + autoCompleteDays * 24 * 60 * 60 * 1000)

    await sendDeliveryConfirmEmail({
      to:             contact.email,
      firstName:      contact.first_name,
      bookingLabel:   bookingLabel(booking),
      autoCompleteOn: formatManilaTimestamp(completesAt.toISOString()),
      bookingKey:     bookingUrlKey(booking.reference_number, booking.booking_id),
    })
  } catch (err) {
    console.error('[notifications] delivery confirmation email failed', booking.booking_id, err)
    logSystemError('notification.service', 'email_event', err, { booking_id: booking.booking_id })
  }
}
