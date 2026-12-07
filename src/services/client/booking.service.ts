import { BookingModel, type DecideResult } from '../../models/client/booking.model.js'
import { bookingReportFlags } from '../driver/report-clearance.service.js'
import { pool } from '../../lib/database.js'
import {
  CreateBookingRequest,
  ResubmitBookingInput,
  BookingRevision,
  UpdateBookingInput,
  UpdateDestinationInput,
  BookingWithRelations,
  BookingDestination,
  BookingCargoItem,
  GmReviewInput,
  StoredStopsAndCargo,
} from '../../types/client/booking.types.js'
import { findClientVisibleForBooking } from '../../models/admin/documents.model.js'
import type { ClientBookingDocument } from '../../types/documents.types.js'
import { optimizeDestinationsService } from '../maps/routeOptimization.service.js'
import { invalidateEta } from '../maps/eta.service.js'
import { MAX_DESTINATIONS_PER_BOOKING } from '../../lib/booking-limits.js'
import { logEvent } from '../../lib/log-event.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'
import { badRequest, conflict, notFound } from '../../lib/http-error.js'
import { requestDriverCallCheck } from '../notification/driver-call.scheduler.js'
import { bookingRef, bookingRefById } from '../../lib/booking-ref.js'
import { isBeforeScheduledDay, phDay, phDayPlusMonth, phTimeHHMM, SAME_DAY_LATEST_CALL_TIME, sameDayBookingOpen } from '../../lib/ph-date.js'
import { MAX_RESUBMISSIONS } from '../../lib/resubmission.js'
import { clientCancelReasonText } from '../../lib/client-cancel-reasons.js'
import { normalizeRejectionFields, rejectionFieldList, REJECTION_FIELDS, type RejectionField } from '../../lib/rejection-fields.js'
import { notifyStage, hasGmApprovers, emailDeliveryConfirm } from '../notification/notification.service.js'
import { assertBookingVehicleInService, crewOnBooking, releaseCrew } from '../admin/fleet-availability.service.js'
import {
  assertStopProximity,
  stopCoordinates,
  type GeofenceOutcome,
  type StopProofPosition,
} from '../../lib/stop-geofence.js'
import { claimDeliveryStart } from '../driver/start-delivery.service.js'
import { assertNoPendingLoadTransfer } from '../driver/crew-actor.js'

/**
 * How far ahead a client has to book: today until 12:00 noon (Monday to
 * Saturday, see sameDayBookingOpen), otherwise tomorrow at the earliest; one
 * month out at the latest. A same-day call time must be later than now and no
 * later than 12:00 noon.
 *
 * Compared in Philippine calendar days, matching the `date` column — the
 * server's own timezone must not decide what "today" means to a client in
 * Manila.
 *
 * Every day of the week is open for transit, Sundays included. Office hours
 * only decide whether today is still offered, never which days a truck can run.
 */
function validateScheduleDate(scheduleDate: string, callTime?: string): void {
  const scheduled = scheduleDate.slice(0, 10)
  const today     = phDay()

  if (scheduled === today) {
    if (!sameDayBookingOpen()) {
      throw badRequest('Same-day bookings close at 12:00 noon, Monday to Saturday. Please pick a later date.')
    }
    // A same-day call time already gone is no booking at all.
    if (callTime && callTime.slice(0, 5) <= phTimeHHMM()) {
      throw badRequest('For a same-day booking, the call time must be later than now')
    }
    if (callTime && callTime.slice(0, 5) > SAME_DAY_LATEST_CALL_TIME) {
      throw badRequest('For a same-day booking, the call time can be no later than 12:00 PM')
    }
    return
  }

  if (scheduled < today) {
    throw badRequest('Booking date cannot be in the past')
  }

  // At most one month ahead (company rule, 2026-10-12): the same calendar day
  // next month is the last bookable day.
  const latest = phDayPlusMonth()
  if (scheduled > latest) {
    throw badRequest(`Booking cannot be scheduled more than 1 month in advance (latest: ${latest})`)
  }
}

const NON_DELETABLE_STATUSES = ['approved', 'assigned', 'in_transit', 'delivered', 'completed', 'failed']

/**
 * Who is asking, resolved from the session by `attachClientScope`.
 *
 * `clientId` is set only for client-role callers; every other role carries null
 * and is unaffected by the checks below. Passing this is deliberately mandatory
 * on every function that can reach a booking: an optional viewer would let a
 * forgotten call site silently skip the ownership check, which is the one
 * failure mode a scoping fix must not have.
 */
export interface BookingViewer {
  role:     string
  clientId: string | null
  /** The caller's own driver row, when they are a driver. */
  driverId?: string | null
}

const isClientViewer = (viewer: BookingViewer): boolean => viewer.role === 'client'
const isDriverViewer = (viewer: BookingViewer): boolean => viewer.role === 'driver'

/**
 * A client may only ever reach their own bookings, and a driver only the
 * bookings they are crewed on (as main or second driver). Staff pass straight
 * through.
 *
 * The driver half needs `driverId` from attachDriverScope on the route; a
 * driver without one (no driver row, or a route that forgot the middleware)
 * reaches nothing, which is the safe way for that mistake to fail.
 *
 * Reported as "not found" rather than "forbidden" so the reply never confirms
 * that another company's booking exists.
 */
function assertBookingOwnership(
  booking: { client_id: string; driver_assignments?: Array<{ driver_id: string }> | null },
  viewer: BookingViewer,
): void {
  if (isClientViewer(viewer)) {
    if (!viewer.clientId || booking.client_id !== viewer.clientId) {
      throw new Error('Booking not found')
    }
    return
  }
  if (isDriverViewer(viewer)) {
    const onCrew = !!viewer.driverId &&
      (booking.driver_assignments ?? []).some((a) => a.driver_id === viewer.driverId)
    if (!onCrew) throw new Error('Booking not found')
  }
}

/** The driver half of the rule, for callers that hold only a booking id. */
async function assertDriverOnCrew(bookingId: string, viewer: BookingViewer, what = 'Booking'): Promise<void> {
  const ok = !!viewer.driverId && await BookingModel.isDriverIdOnBooking(bookingId, viewer.driverId)
  if (!ok) throw new Error(`${what} with ID ${bookingId} not found`)
}

/**
 * The same ownership rule, for callers that hold only a booking id and do not
 * want the booking itself — the live-position read and the route geometry.
 *
 * Costs one narrow query, and only ever for a client; every other role returns
 * before it runs. Reported as "not found" for the reason above.
 */
export async function assertBookingVisible(
  bookingId: string,
  viewer:    BookingViewer,
): Promise<void> {
  if (isDriverViewer(viewer)) return assertDriverOnCrew(bookingId, viewer)
  if (!isClientViewer(viewer)) return
  const owner = await BookingModel.findBookingOwner(bookingId)
  if (!owner || !viewer.clientId || owner.client_id !== viewer.clientId) {
    throw new Error(`Booking with ID ${bookingId} not found`)
  }
}

/**
 * Ownership of a stop is ownership of its booking. Costs one extra query, and
 * only ever for a client — staff and the driver app return before it runs.
 */
async function assertDestinationOwnership(
  destinationId: string,
  viewer:        BookingViewer,
): Promise<void> {
  if (isDriverViewer(viewer)) {
    const owner = await BookingModel.findDestinationOwner(destinationId)
    if (!owner) throw new Error(`Destination with ID ${destinationId} not found`)
    return assertDriverOnCrew(owner.booking_id, viewer, 'Destination')
  }
  if (!isClientViewer(viewer)) return
  const owner = await BookingModel.findDestinationOwner(destinationId)
  if (!owner || !viewer.clientId || owner.client_id !== viewer.clientId) {
    throw new Error(`Destination with ID ${destinationId} not found`)
  }
}

/** Pending late confirmations per booking (late-confirmation.service). */
export async function pendingLateCounts(bookingIds: string[]): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ booking_id: string; n: number }>(
    `SELECT booking_id, count(*)::int AS n FROM late_confirmations
      WHERE status = 'pending' AND booking_id = ANY($1::uuid[]) GROUP BY booking_id`,
    [bookingIds])
  return new Map(rows.map((r) => [r.booking_id, r.n]))
}

export interface PaginatedBookingsMeta {
  total:        number
  page:         number
  limit:        number
  totalPages:   number
  statusCounts: Record<string, number>
}

export async function getAllBookingsPaginatedService(params: {
  page:    number
  limit:   number
  status?: string | null
  search?: string | null
  dateFrom?: string | null
  dateTo?:   string | null
  order?:    'created' | 'schedule'
  reverse?:  boolean
}, viewer: BookingViewer): Promise<{ data: BookingWithRelations[]; meta: PaginatedBookingsMeta }> {
  const page  = Math.max(1, params.page)
  const limit = Math.min(Math.max(1, params.limit), 100)

  const clientId = isClientViewer(viewer) ? viewer.clientId : null

  // A client whose account resolves to no company sees nothing rather than
  // falling through to the unscoped query. `attachClientScope` already 403s
  // this case; belt and braces, because the cost of being wrong here is a leak.
  if (isClientViewer(viewer) && !clientId) {
    return {
      data: [],
      meta: { total: 0, page, limit, totalPages: 1, statusCounts: { all: 0 } },
    }
  }

  const [{ rows, total }, statusCounts] = await Promise.all([
    BookingModel.findAllPaginated({ page, limit, status: params.status, search: params.search, dateFrom: params.dateFrom, dateTo: params.dateTo, clientId, order: params.order, reverse: params.reverse }),
    BookingModel.countByStatus(clientId),
  ])

  // Staff only: how many late confirmations (after a driver swap) wait for the
  // office on each row, for the list's "Late confirmation" badge.
  if (!isClientViewer(viewer) && rows.length > 0) {
    const ids = rows.map((r) => r.booking_id)
    const [counts, flags] = await Promise.all([
      pendingLateCounts(ids).catch(() => new Map<string, number>()),
      // Open driver reports ("Driver Reported") and an uncleared vendor vehicle.
      isDriverViewer(viewer) ? Promise.resolve(new Map()) : bookingReportFlags(ids).catch(() => new Map()),
    ])
    for (const r of rows as any[]) {
      r.late_pending = counts.get(r.booking_id) ?? 0
      Object.assign(r, flags.get(r.booking_id) ?? { driver_report_open: null, vendor_vehicle_hold: null })
    }
  }

  return {
    data: rows,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      statusCounts,
    },
  }
}


export async function getAllBookingsService(viewer: BookingViewer): Promise<BookingWithRelations[]> {
  // Same select and ordering as findAll, so the response shape is unchanged —
  // a client just never sees another company's rows in it.
  if (isClientViewer(viewer)) {
    return viewer.clientId ? (await BookingModel.findByClientId(viewer.clientId) ?? []) : []
  }
  return await BookingModel.findAll() ?? []
}

export async function getBookingByIdService(
  bookingId: string,
  viewer:    BookingViewer,
): Promise<BookingWithRelations> {
  const booking = await BookingModel.findById(bookingId)
  if (!booking) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(booking, viewer)

  // A driver is told which seat they hold, so the app can show the trip
  // controls to the main driver and a read-only view to the second driver.
  if (isDriverViewer(viewer) && viewer.driverId) {
    const mine = booking.driver_assignments?.find((a) => a.driver_id === viewer.driverId)
    if (mine) booking.my_crew_role = mine.crew_role === 'second' ? 'second' : 'lead'
  }
  // Staff only: open driver reports ("Driver Reported") and an uncleared vendor vehicle.
  if (!isClientViewer(viewer) && !isDriverViewer(viewer)) {
    const flags = await bookingReportFlags([bookingId]).catch(() => new Map())
    Object.assign(booking, flags.get(bookingId) ?? { driver_report_open: null, vendor_vehicle_hold: null })
  }
  return booking
}

export async function getBookingsByClientService(
  clientId: string,
  viewer:   BookingViewer,
): Promise<BookingWithRelations[]> {
  // Pinned, not rejected: a client always gets their own list whatever id the
  // URL carries. Rejecting would turn a merely stale cached client_id in the
  // browser into a 404, and the outcome we care about is identical.
  const scoped = isClientViewer(viewer) ? viewer.clientId : clientId
  if (!scoped) return []
  return await BookingModel.findByClientId(scoped) ?? []
}

/**
 * A driver's bookings.
 *
 * Pinned to the caller's own driver id for a driver, exactly as the client list
 * is: the route takes `:driverId` from the URL, and trusting it let any driver
 * read another's whole run sheet — client company, origins, drop-offs, cargo and
 * schedule. Operations and admins still pass whatever the URL carries, because
 * dispatch legitimately reads any driver's day.
 *
 * A driver whose row could not be resolved scopes to nothing rather than
 * falling back to the URL, so a lookup failure cannot widen access.
 */
export async function getBookingsByDriverService(
  driverId: string,
  viewer:   BookingViewer,
): Promise<BookingWithRelations[]> {
  const scoped = isDriverViewer(viewer) ? viewer.driverId : driverId
  if (!scoped) return []
  return await BookingModel.findByDriverId(scoped) ?? []
}

export async function createBookingService(
  input: CreateBookingRequest,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  // The owning company is never taken from the request body for a client: the
  // session decides, so a client cannot file a booking against another company.
  // A non-client caller may still name one, leaving booking-on-behalf possible
  // without another change here.
  const clientId = isClientViewer(viewer) ? viewer.clientId : input.client_id
  if (!clientId) throw badRequest('client_id is required')

  if (!input.destinations || input.destinations.length === 0) {
    throw badRequest('At least one destination is required')
  }
  if (input.destinations.length > MAX_DESTINATIONS_PER_BOOKING) {
    throw badRequest(`A booking can have at most ${MAX_DESTINATIONS_PER_BOOKING} drop-offs`)
  }

  validateScheduleDate(input.schedule_date, input.call_time)

  const orders = input.destinations.map((d) => d.sequence_order)
  if (new Set(orders).size !== orders.length) {
    throw badRequest('sequence_order must be unique per destination')
  }

  const booking = await BookingModel.create({ ...input, client_id: clientId })
  if (!booking) throw new Error('Failed to create booking')

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_created',
    description: `Booking ${bookingRef(booking)} created for client ${booking.client_id}`,

  })

  // Stage 1: straight to the general manager for approval.
  void routeNewBookingToGm(booking, userId)

  // Put the stops in driving order — AFTER the reply, never before it.
  void reoptimizeBookingStops(booking)

  return booking
}

/**
 * Reorder a booking's drop-offs into Google's suggested driving order.
 *
 * This used to run inline, before the insert, and it was the single slowest
 * thing about creating a booking: an OAuth exchange plus a call to a
 * vehicle-routing solver, occasionally twice when the first attempt came back
 * with no visits — none of it with a timeout, so a hung Google request hung the
 * client's "Book Transit" spinner with it, indefinitely.
 *
 * None of that needs to happen before the client is told their booking exists.
 * Stop order matters to the driver, who sees it at assignment time at the
 * earliest, and a booking with the client's own ordering is perfectly usable
 * until then. So the booking is committed and acknowledged first and the order
 * is improved a moment later; if Google is slow, broken, or refuses the route,
 * the booking simply keeps the order the client entered.
 */
async function reoptimizeBookingStops(booking: BookingWithRelations): Promise<void> {
  try {
    const stops = booking.booking_destinations ?? []
    // One stop has no order to optimise.
    if (stops.length < 2) return

    const originHasCoords = booking.origin_latitude != null && booking.origin_longitude != null
    const allHaveCoords   = stops.every((d) => d.latitude != null && d.longitude != null)
    if (!originHasCoords || !allHaveCoords) return

    const ordered = [...stops].sort((a, b) => a.sequence_order - b.sequence_order)

    const optimized = await optimizeDestinationsService(
      { latitude: Number(booking.origin_latitude), longitude: Number(booking.origin_longitude) },
      ordered.map((d) => ({
        address:        d.address,
        latitude:       Number(d.latitude),
        longitude:      Number(d.longitude),
        sequence_order: d.sequence_order,
      })),
      booking.schedule_date,
      booking.call_time,
    )

    // Results come back keyed by position in the list above, so a repeated
    // address cannot pull two stops onto the same number.
    const order = optimized.map((o) => ({
      destination_id: ordered[o.index].destination_id,
      sequence_order: o.optimized_sequence_order,
    }))

    // Every stop must be accounted for, or the write would leave a gap.
    if (order.length !== ordered.length) return

    const unchanged = order.every(
      (o, i) => o.destination_id === ordered[i].destination_id && o.sequence_order === ordered[i].sequence_order,
    )
    if (unchanged) return

    const applied = await BookingModel.resequenceDestinations(booking.booking_id, order)
    if (!applied) {
      console.warn('[booking] stop order changed while optimising; keeping the current order', booking.booking_id)
    }
  } catch (err) {
    console.warn('[booking] route optimisation failed; keeping the order the client entered', booking.booking_id, err)
  }
}

/**
 * Send a freshly created (or resubmitted) booking into the approval chain by
 * notifying the GM stage. A booking is never approved without a person: with
 * no active General Manager or Company Administrator it stays pending in the
 * approval queue until one exists and approves it (that used to auto-approve,
 * removed 2026-10-24).
 */
async function routeNewBookingToGm(
  booking: BookingWithRelations,
  userId?: string | null,
): Promise<void> {
  try {
    if (!(await hasGmApprovers())) {
      // Nobody to notify; the booking waits in the queue for the first approver.
      console.warn('[booking] no active General Manager or Company Administrator; booking left pending',
        booking.booking_id, { submitted_by: userId ?? null })
      return
    }
    await notifyStage('gm_pending', booking)
  } catch (err) {
    console.error('[booking] failed to route new booking to the GM stage', booking.booking_id, err)
  }
}

/** A client change to a booking that was already decided. Points nowhere else: approved is final. */
const BOOKING_NOT_EDITABLE = 'This booking has already been reviewed and can no longer be changed.'

export async function updateBookingService(
  bookingId: string,
  input: UpdateBookingInput,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)

  // A client may change a booking only while it still waits for the General
  // Manager: no decision yet and nobody assigned. After that, operations have
  // planned the day, vehicle and driver around it. An approved booking is final
  // (user 2026-12-03, the client's rule: no take-backs), so the message points
  // nowhere else. A rejected booking has its own Edit & Resubmit
  // (POST /:id/resubmit).
  if (existing.status !== 'pending' || existing.gm_status !== 'pending') {
    throw conflict(BOOKING_NOT_EDITABLE)
  }
  const crew = await crewOnBooking(bookingId)
  if (crew.driver_id || crew.truck_id) {
    throw conflict('A vehicle and driver are already assigned to this booking, so it can no longer be changed.')
  }

  if (input.schedule_date) {
    validateScheduleDate(input.schedule_date, input.call_time ?? existing.call_time ?? undefined)
  }

  const booking = await BookingModel.update(bookingId, input)
  // The General Manager decided between the read above and the write.
  if (!booking) throw conflict(BOOKING_NOT_EDITABLE)

  // The driver's call time was set against the old start; a new day or start
  // time could leave it after the start (or two days early). Clear it so the
  // driver follows the client's new time until operations set a new one.
  const startMoved =
    (input.schedule_date !== undefined && String(input.schedule_date).slice(0, 10) !== String(existing.schedule_date ?? '').slice(0, 10)) ||
    (input.call_time !== undefined && String(input.call_time).slice(0, 5) !== String(existing.call_time ?? '').slice(0, 5))
  if (startMoved && existing.driver_call_time) {
    await BookingModel.setDriverCallTime(bookingId, null)
    requestDriverCallCheck()
    logEvent({
      user_id:     userId,
      log_type:    'booking',
      action:      'booking_driver_call_time_set',
      description: `Driver call time for booking ${bookingRef(booking)} cleared because the booking's date or call time changed — the client's call time applies`,
    })
  }

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_updated',
    description: `Booking ${bookingRef(booking)} updated`,

  })
  void notifyStage('pending_changed', booking)

  return booking
}

export async function updateBookingStatusService(
  bookingId: string,
  status: string,
  viewer: BookingViewer,
  userId?: string | null,
  // The administrator's remarks when turning a booking down. Stored on the
  // booking and sent to the client with the rejection notification.
  rejectionReason?: string | null,
  // The administrator's remarks when approving. Required to approve, and shown
  // in the client's and the admin transaction history.
  approvalRemarks?: string | null,
  // The booking's review_version as the caller's screen showed it. Required to
  // approve or reject a pending booking.
  expectedVersion?: number | null,
  // What the client has to correct, when this rejects a pending booking.
  rejectionFields?: string[] | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)

  const statusOrder  = ['pending', 'approved', 'assigned', 'in_transit', 'delivered', 'completed', 'cancelled']
  const currentIndex = statusOrder.indexOf(existing.status)
  const newIndex     = statusOrder.indexOf(status)

  if (newIndex === currentIndex) return existing

  // Failed is final, like Completed: set only when no drop-off was delivered,
  // never changed by hand (it isn't in statusOrder, so the order check below
  // would otherwise let anything through).
  if (existing.status === 'failed' || status === 'failed') {
    throw new Error("A failed booking is final; its status can't be changed by hand")
  }

  // Past the drop-offs, the only way forward is confirmation. The crew is
  // already released and the delivery settled, so none of the completion side
  // effects below may run a second time.
  if (status === 'completed' && existing.status === 'delivered') {
    if (viewer.role !== 'client') {
      throw new Error("Cannot change status to 'completed' — only the client can confirm a delivered booking")
    }
    return confirmCompletionService(bookingId, viewer, userId)
  }
  if (status === 'delivered') {
    throw new Error("Cannot change status to 'delivered' by hand — it is set when the driver finishes the last drop-off")
  }

  if (newIndex < currentIndex && status !== 'cancelled') {
    throw new Error(`Cannot change status from '${existing.status}' back to '${status}'`)
  }

  // Approving is a decision with remarks, same as rejecting. Checked before any
  // write. Only a pending booking can be approved (the order check above stops
  // every other way back to 'approved').
  const decidingPending = existing.status === 'pending' && (status === 'approved' || status === 'cancelled')
  const approving = decidingPending && status === 'approved'
  if (approving && !approvalRemarks?.trim()) {
    throw new Error("Cannot change status to 'approved' without remarks. Add remarks to approve the booking.")
  }
  // Rejecting names what is wrong, so the client corrects only that.
  const fields = normalizeRejectionFields(rejectionFields)
  if (decidingPending && !approving && fields.length === 0) {
    throw badRequest('Mark at least one detail the client has to correct')
  }

  let booking: BookingWithRelations | null
  if (decidingPending) {
    // The Company Administrator's own decision on a waiting booking: applied in
    // one step, and only on the version their screen showed (the client may
    // have edited it after their screen loaded).
    const result = await BookingModel.decidePending(
      bookingId,
      requireExpectedVersion(expectedVersion, bookingId, userId),
      approving
        ? { by: 'admin', outcome: 'approved', remarks: approvalRemarks!.trim() }
        : { by: 'admin', outcome: 'rejected', reason: rejectionReason ?? null, userId: userId ?? null, fields },
    )
    refuseUnlessApplied(result, bookingId, userId)
    booking = await BookingModel.findById(bookingId)
  } else {
    // Any other move (an operational cancel of an approved or assigned booking,
    // a lifecycle step): refused when the screen that asked for it is behind.
    if (expectedVersion != null && (existing.review_version ?? 1) !== expectedVersion) {
      refuseUnlessApplied('stale', bookingId, userId)
    }
    // A cancellation is a decision with an author: record who made it and why, so
    // the client can be told the reason and the record shows it was the
    // administrator — not the general manager, who may never have seen it.
    booking = status === 'cancelled'
      ? await BookingModel.cancelBooking(bookingId, { reason: rejectionReason, cancelledBy: userId })
      : await BookingModel.updateStatus(bookingId, status)
  }
  if (!booking) throw new Error('Failed to update booking status')

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      `booking_${status}`,
    description: status === 'cancelled' && rejectionReason
      ? `Booking ${bookingRef(booking)} rejected by the Administrator: ${rejectionReason}`
        + (fields.length ? `. To correct: ${rejectionFieldList(fields)}` : '')
      : `Booking ${bookingRef(booking)} marked as ${status}`,

  })

  // Approving the booking via the top-level status control hands it to
  // operations (decidePending already closed a still-pending GM stage and stored
  // the remarks), so notify the operations manager to select a vehicle and driver.
  if (approving) {
    // The Company Admin approved it on their own authority; record that it was them.
    await BookingModel.recordDecision(bookingId, 'gm', userId)
    const advanced = await BookingModel.findById(bookingId)
    logEvent({
      user_id:     userId,
      log_type:    'booking',
      action:      'booking_approved_to_ops',
      description: `Booking ${bookingRef(advanced ?? booking)} approved; routed to the Operations Manager. Remarks: ${approvalRemarks!.trim()}`,
    })
    void notifyStage('ops_pending', advanced ?? booking)
    void notifyStage('approved_admin', advanced ?? booking, { reason: approvalRemarks!.trim() })
  }

  // The delivery is over: settle the delivery record. The driver and vehicle
  // are NOT freed here: they are freed only when the vehicle is confirmed back
  // at the 8338 parking (driverConfirmFleetReturnService). Releasing again on a
  // completion days later could also wipe a reservation on their next booking.
  if (status === 'completed') {
    await BookingModel.settleDelivery(bookingId, 'delivered')
  } else if (status === 'cancelled') {
    await BookingModel.settleDelivery(bookingId, 'failed')
    void releaseBookingCrew(bookingId)

    // Tell the client their booking was turned down, and why. Only for a booking
    // that hadn't already been rejected upstream, so the client isn't told twice
    // about the same decision.
    if (existing.status !== 'cancelled' && existing.gm_status !== 'rejected') {
      void notifyStage('rejected_admin', booking, { reason: rejectionReason, fields })
    }
  }

  return booking
}

/**
 * Return a finished booking's driver and vehicle to their resting states. Best
 * effort — a booking that never got an assignment simply has no crew to release.
 */
async function releaseBookingCrew(bookingId: string): Promise<void> {
  try {
    const { driver_id, truck_id, second_driver_id } = await crewOnBooking(bookingId)
    await releaseCrew(driver_id, truck_id, second_driver_id)
  } catch (err) {
    console.error('[booking] failed to release crew for booking', bookingId, err)
  }
}

/**
 * The general manager's decision — the only approval gate on a booking. An
 *
 * A rejection carries the GM's remarks and cancels the booking, so it drops out
 * of the queue instead of sitting there un-actionable. The remarks are stored on
 * the booking and shown to the client in the rejection notification.
 */
export async function gmReviewService(
  bookingId: string,
  input: GmReviewInput,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)

  if (existing.gm_status !== 'pending' || existing.status !== 'pending') {
    throw conflict(DECISION_TAKEN)
  }
  if (input.gm_status === 'rejected' && !input.rejection_reason?.trim()) {
    throw new Error('Remarks explaining the rejection are required')
  }
  const fields: RejectionField[] = normalizeRejectionFields(input.rejection_fields)
  if (input.gm_status === 'rejected' && fields.length === 0) {
    throw badRequest('Mark at least one detail the client has to correct')
  }
  if (input.gm_status === 'approved' && !input.approval_remarks?.trim()) {
    throw new Error('Remarks are required to approve a booking')
  }

  // One step, only on the version the General Manager's screen showed: the
  // stage, the remarks and the status (approved → operations, rejected →
  // cancelled) change together.
  const result = await BookingModel.decidePending(
    bookingId,
    requireExpectedVersion(input.expected_version, bookingId, userId),
    input.gm_status === 'approved'
      ? { by: 'gm', outcome: 'approved', remarks: input.approval_remarks!.trim() }
      : { by: 'gm', outcome: 'rejected', reason: input.rejection_reason!.trim(), fields },
  )
  refuseUnlessApplied(result, bookingId, userId)
  const booking = await BookingModel.findById(bookingId)
  if (!booking) throw new Error('Failed to update General Manager status')
  await BookingModel.recordDecision(bookingId, 'gm', userId)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      `gm_${input.gm_status}`,
    description: `Booking ${bookingRef(booking)} ${input.gm_status} by General Manager`
      + (input.gm_status === 'approved'
        ? `. Remarks: ${input.approval_remarks!.trim()}`
        : `. To correct: ${rejectionFieldList(fields)}`),

  })

  if (input.gm_status === 'rejected') {
    void notifyStage('rejected_gm', booking, { reason: input.rejection_reason, fields })
    return booking
  }

  // approved: operations selects a vehicle and driver.
  void notifyStage('ops_pending', booking)
  void notifyStage('approved_gm', booking, { reason: input.approval_remarks!.trim() })

  return booking
}

const DECISION_STALE =
  'The client changed this booking after you opened it. Check the new details, then decide again.'
const DECISION_TAKEN =
  'This booking was already approved or rejected by someone else. Showing it as it is now.'
const DECISION_RELOAD =
  'This page is out of date. Reload the booking, then decide again.'

/**
 * The review_version the approver's screen showed. A screen from before this
 * check sends none: refused (reload), so nothing is ever approved blind.
 */
function requireExpectedVersion(
  expected: number | null | undefined,
  bookingId: string,
  userId?: string | null,
): number {
  if (typeof expected === 'number' && Number.isInteger(expected)) return expected
  logDecisionRefused('no_version', bookingId, userId)
  throw conflict(DECISION_RELOAD)
}

/** Turn a decision that did not apply into the 409 / 404 the approver sees. */
function refuseUnlessApplied(result: DecideResult, bookingId: string, userId?: string | null): void {
  if (result === 'applied') return
  if (result === 'missing') throw notFound('Booking not found')
  logDecisionRefused(result, bookingId, userId)
  throw conflict(result === 'stale' ? DECISION_STALE : DECISION_TAKEN)
}

// A refusal is the system's act, not the person's: system log, never audit.
function logDecisionRefused(
  why: 'stale' | 'decided' | 'no_version',
  bookingId: string,
  userId?: string | null,
): void {
  void bookingRefById(bookingId).then((ref) => logSystem({
    log_level:  'info',
    event_type: 'db_event',
    source:     'booking.service',
    message:    why === 'stale'
      ? `Decision on booking ${ref} refused: the client changed it after the approver's screen loaded it`
      : why === 'decided'
        ? `Decision on booking ${ref} refused: it was already decided`
        : `Decision on booking ${ref} refused: the screen sent no booking version (out of date)`,
    metadata:   { action: 'booking_decision_refused', reason: why, booking_id: bookingId },
    user_id:    userId ?? null,
  })).catch(() => {})
}

/**
 * Whether a booking is an 8338 rejection still waiting on the client: turned
 * down by the General Manager or cancelled by the Company Administrator, never
 * crewed, not yet closed by the client and not yet resubmitted. Only these can
 * be resubmitted or closed: a booking that had a driver and vehicle on it was
 * cancelled for operational reasons.
 */
function isAwaitingClientAfterRejection(booking: BookingWithRelations): boolean {
  return booking.status === 'cancelled'
    && !booking.client_closed_at
    && !booking.resubmitted_as
    && booking.ops_status !== 'assigned'
    && (booking.gm_status === 'rejected' || !!booking.cancelled_by)
    // The client's own cancel before approval is not a rejection.
    && !booking.client_cancelled_at
}

/**
 * Whether the rejected booking's own date and time could still be booked
 * today. When they can't (the day passed, or same-day booking closed), date
 * and time are open in the resubmission even if they were not marked wrong
 * (user 2026-12-07): otherwise the client could neither keep nor change them.
 * Web mirror: lib/booking-rejection-fields.ts scheduleStillBookable.
 */
function scheduleStillBookable(booking: BookingWithRelations): boolean {
  try {
    validateScheduleDate(String(booking.schedule_date ?? '').slice(0, 10), String(booking.call_time ?? '').slice(0, 5))
    return true
  } catch {
    return false
  }
}

/**
 * The parts of a resubmission the client may change: those the rejection
 * marked wrong (all, for a rejection from before 2026-12-07 or an operational
 * cancel), plus date and time when the old ones can no longer be booked.
 */
export function editableAfterRejection(booking: BookingWithRelations): Set<RejectionField> {
  const marked = booking.rejection_fields
  const open = new Set<RejectionField>(marked == null ? REJECTION_FIELDS : normalizeRejectionFields(marked))
  if ((!open.has('pickup_date') || !open.has('pickup_time')) && !scheduleStillBookable(booking)) {
    open.add('pickup_date')
    open.add('pickup_time')
  }
  return open
}

/**
 * The resubmission as it will be stored: what the client sent for the parts
 * they may change, the rejected booking's own values for every other part. The
 * form locks those parts already; this is what makes the lock hold for an old
 * page or a hand-made request.
 */
function applyRejectionLocks(
  rejected: BookingWithRelations,
  stored: StoredStopsAndCargo,
  input: ResubmitBookingInput,
  open: Set<RejectionField>,
): ResubmitBookingInput {
  const out: ResubmitBookingInput = { ...input }
  const num = (v: unknown) => (v == null ? undefined : Number(v))

  if (!open.has('pickup_date')) out.schedule_date = String(rejected.schedule_date ?? '').slice(0, 10)
  if (!open.has('pickup_time')) out.call_time     = String(rejected.call_time ?? '').slice(0, 5)
  if (!open.has('pickup_location')) {
    out.origin           = rejected.origin ?? ''
    out.origin_latitude  = num(rejected.origin_latitude)
    out.origin_longitude = num(rejected.origin_longitude)
  }
  if (!open.has('documents')) {
    out.transaction_documents = ((rejected.transaction_documents as string[] | null | undefined) ?? []).filter(Boolean)
  }

  // Cargo lines name their drop-off by sequence_order. Whichever side is kept,
  // the n-th drop-off of the client's list is the n-th of the stored one.
  const inputOrders  = [...input.destinations].map((d) => d.sequence_order).sort((x, y) => x - y)
  const storedOrders = stored.destinations.map((d) => d.sequence_order).sort((x, y) => x - y)

  if (!open.has('cargo')) {
    if (open.has('dropoffs') && input.destinations.length !== stored.destinations.length) {
      throw badRequest('Only the drop-off addresses can change in this resubmission: the cargo was not marked for correction, so drop-offs cannot be added or removed.')
    }
    out.cargo_items = stored.cargo_items.map((c) => {
      if (c.dropoff_sequence_order == null || open.has('dropoffs') === false) return { ...c }
      const rank = storedOrders.indexOf(c.dropoff_sequence_order)
      return { ...c, dropoff_sequence_order: rank >= 0 ? inputOrders[rank] : undefined }
    })
    out.required_volume_cbm    = num(rejected.required_volume_cbm)
    out.required_weight_kg     = num(rejected.required_weight_kg)
    out.required_length_cm     = num(rejected.required_length_cm)
    out.required_net_weight_kg = num(rejected.required_net_weight_kg)
    out.stackable_required     = rejected.stackable_required ?? undefined
    out.non_stackable_cargo    = rejected.non_stackable_cargo ?? undefined
  }

  if (!open.has('dropoffs')) {
    out.destinations = stored.destinations.map((d) => ({ ...d }))
    if (open.has('cargo')) {
      // The client's cargo points at the client's list; move it onto the stored one.
      out.cargo_items = (input.cargo_items ?? []).map((c) => {
        const order = (c as { dropoff_sequence_order?: number }).dropoff_sequence_order
        if (order == null) return c
        const rank = inputOrders.indexOf(order)
        return { ...c, dropoff_sequence_order: rank >= 0 ? storedOrders[rank] : undefined }
      })
    }
  }
  return out
}

/**
 * The client corrected a rejected booking and sends it back for review. It
 * becomes a NEW booking with a new reference number (user 2026-12-07); the
 * rejected one stays cancelled and points at it. Only the parts the rejection
 * marked wrong are taken from the request (applyRejectionLocks), and every
 * rule `createBookingService` applies to a new booking applies here too.
 */
export async function resubmitBookingService(
  bookingId: string,
  input: ResubmitBookingInput,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw notFound('Booking not found')
  assertBookingOwnership(existing, viewer)

  if (existing.resubmitted_as) {
    throw conflict(`This booking was already resubmitted as ${existing.resubmitted_as_reference ?? 'a new booking'}.`)
  }
  if (!isAwaitingClientAfterRejection(existing)) {
    throw conflict('Only a rejected booking can be resubmitted')
  }
  // Three corrections per chain of bookings; after the third rejection the
  // client can only make a new booking if still needed.
  if ((existing.resubmission_count ?? 0) >= MAX_RESUBMISSIONS) {
    throw conflict(`This booking was already resubmitted ${MAX_RESUBMISSIONS} times, the most allowed, so the rejection is final. Make a new booking if you still need the delivery.`)
  }

  if (!input.destinations || input.destinations.length === 0) {
    throw badRequest('At least one destination is required')
  }
  const stored = await BookingModel.findStopsAndCargo(bookingId)
  const merged = applyRejectionLocks(existing, stored, input, editableAfterRejection(existing))

  if (merged.destinations.length > MAX_DESTINATIONS_PER_BOOKING) {
    throw badRequest(`A booking can have at most ${MAX_DESTINATIONS_PER_BOOKING} drop-offs`)
  }
  validateScheduleDate(merged.schedule_date, merged.call_time)
  const orders = merged.destinations.map((d) => d.sequence_order)
  if (new Set(orders).size !== orders.length) {
    throw badRequest('sequence_order must be unique per destination')
  }
  if (!merged.transaction_documents?.length) {
    throw badRequest('At least one transaction document is required')
  }

  const booking = await BookingModel.resubmitAsNew(bookingId, { ...merged, client_id: existing.client_id }, userId)
  if (!booking) throw conflict('This booking was already resubmitted or closed. Reload it to see where it stands.')

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_resubmitted',
    description: `Booking ${bookingRef(booking)} submitted by the client in place of rejected booking ${bookingRef(existing)}` +
                 (existing.rejection_reason ? ` (rejected: ${existing.rejection_reason})` : '') +
                 (existing.rejection_fields?.length ? `. Corrected: ${rejectionFieldList(existing.rejection_fields)}` : ''),
  })

  void routeNewBookingToGm(booking, userId)
  void reoptimizeBookingStops(booking)

  return booking
}

/**
 * The client changes a booking still waiting for the General Manager: the full
 * booking (pickup, date, drop-offs, cargo, attachments), through the same form
 * as a new booking (user 2026-11-27). Once the General Manager approves or
 * rejects it, this is refused: an approved booking is final (no changes, no
 * cancellation; the client's rule, 2026-12-03), a rejected one changes through
 * Edit & Resubmit (Lalamove / Grab Express: an order can be changed until it is
 * accepted). It stays pending and keeps its
 * place in the General Manager's queue; no change history is kept while pending.
 */
export async function editPendingBookingService(
  bookingId: string,
  input: ResubmitBookingInput,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw notFound('Booking not found')
  assertBookingOwnership(existing, viewer)

  const NOT_EDITABLE = BOOKING_NOT_EDITABLE
  if (existing.status !== 'pending' || existing.gm_status !== 'pending') throw conflict(NOT_EDITABLE)

  if (!input.destinations || input.destinations.length === 0) {
    throw badRequest('At least one destination is required')
  }
  if (input.destinations.length > MAX_DESTINATIONS_PER_BOOKING) {
    throw badRequest(`A booking can have at most ${MAX_DESTINATIONS_PER_BOOKING} drop-offs`)
  }
  validateScheduleDate(input.schedule_date, input.call_time)
  const orders = input.destinations.map((d) => d.sequence_order)
  if (new Set(orders).size !== orders.length) {
    throw badRequest('sequence_order must be unique per destination')
  }

  const booking = await BookingModel.editPending(bookingId, input)
  // The General Manager decided between the read above and the row lock.
  if (!booking) throw conflict(NOT_EDITABLE)

  // Same rule as updateBookingService: a driver call time set against the old
  // start would now be wrong, so it is cleared until operations set a new one.
  const startMoved =
    String(input.schedule_date).slice(0, 10) !== String(existing.schedule_date ?? '').slice(0, 10) ||
    String(input.call_time ?? '').slice(0, 5) !== String(existing.call_time ?? '').slice(0, 5)
  if (startMoved && existing.driver_call_time) {
    await BookingModel.setDriverCallTime(bookingId, null)
    requestDriverCallCheck()
  }

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_updated',
    description: `Booking ${bookingRef(booking)} edited by the client while waiting for approval`,
  })

  void notifyStage('pending_changed', booking)
  void reoptimizeBookingStops(booking)
  return booking
}

/**
 * The client does not want to correct a rejected booking. It stays cancelled
 * and is taken off their Needs Your Attention list for good.
 */
export async function closeRejectedBookingService(
  bookingId: string,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw notFound('Booking not found')
  assertBookingOwnership(existing, viewer)

  if (!isAwaitingClientAfterRejection(existing)) {
    throw conflict('Only a rejected booking can be cancelled this way')
  }
  // Resubmitted the most times allowed: the rejection is already final and
  // the client has nothing left to cancel (user 2026-11-30).
  if ((existing.resubmission_count ?? 0) >= MAX_RESUBMISSIONS) {
    throw conflict(`This booking was already resubmitted ${MAX_RESUBMISSIONS} times, so its rejection is already final.`)
  }

  const booking = await BookingModel.closeByClient(bookingId)
  if (!booking) throw conflict('Only a rejected booking can be cancelled this way')

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_closed_by_client',
    description: `Rejected booking ${bookingRef(booking)} cancelled by the client instead of resubmitted`,
  })

  return booking
}

/**
 * The client cancels their own booking while it still waits for approval
 * (user 2026-12-07). Industry: Lalamove, Grab, Onfleet and Shipday let the
 * customer cancel free until a driver is assigned; here an approved booking is
 * already final (user 2026-12-03), so the window closes at the decision. The
 * record is kept (status cancelled, labelled "Cancelled", never "Rejected"),
 * with an optional reason. Whoever decides bookings is told.
 */
export async function cancelPendingBookingService(
  bookingId: string,
  input: { reason?: string | null; note?: string | null },
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw notFound('Booking not found')
  assertBookingOwnership(existing, viewer)

  const notCancellable =
    'This booking was already approved or rejected, so it can no longer be cancelled here. ' +
    'If something has changed, tap "Talk to our team" in the help assistant.'
  if (existing.status !== 'pending' || existing.gm_status !== 'pending') throw conflict(notCancellable)
  const crew = await crewOnBooking(bookingId)
  if (crew.driver_id || crew.truck_id) {
    throw conflict('A vehicle and driver are already assigned to this booking, so it can no longer be cancelled here.')
  }

  const reason = input.reason ?? null
  const note   = input.note?.trim() || null
  const booking = await BookingModel.cancelPendingByClient(bookingId, { userId: userId ?? null, reason, note })
  // Decided (or assigned) between the read above and the write.
  if (!booking) throw conflict(notCancellable)

  const why = clientCancelReasonText(reason, note)
  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_cancelled_by_client',
    description: `Booking ${bookingRef(booking)} cancelled by the client before approval${why ? ` (${why})` : ''}`,
  })
  void notifyStage('client_cancelled', booking, { reason: why })

  return booking
}

export async function deleteBookingService(
  bookingId: string,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<boolean> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)

  if (NON_DELETABLE_STATUSES.includes(existing.status)) {
    throw new Error(`Cannot delete a booking with status '${existing.status}'`)
  }

  // A booking can be crewed while its own status is still 'pending' — assigning
  // only moves ops_status — so deleting one has to hand the driver and vehicle
  // back the way cancelling does. Read the crew BEFORE the delete: the delivery
  // row goes with the booking, and with it any way of knowing who was on it.
  const { driver_id, truck_id, second_driver_id } = await crewOnBooking(bookingId)

  const result = await BookingModel.remove(bookingId)

  try {
    await releaseCrew(driver_id, truck_id, second_driver_id)
  } catch (err) {
    console.error('[booking] failed to release crew for deleted booking', bookingId, err)
  }

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_deleted',
    description: `Booking ${bookingRef(existing)} deleted`,

  })

  return result
}

export async function getDestinationsByBookingService(
  bookingId: string,
  viewer:    BookingViewer,
): Promise<BookingDestination[]> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)
  return await BookingModel.findDestinationsByBookingId(bookingId) ?? []
}

/**
 * Every file on the booking that its client may see: their own attachments,
 * the pickup and drop-off proof photos, and approved shipment paperwork from
 * staff. Ownership is checked the same way as the booking itself, so a client
 * can only ever read their own company's files.
 */
export async function getBookingDocumentsService(
  bookingId: string,
  viewer:    BookingViewer,
): Promise<ClientBookingDocument[]> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)
  return await findClientVisibleForBooking(bookingId)
}

/**
 * The old and resubmitted values of every resubmission of a booking, for the
 * client and the staff who can see the booking. Empty for a booking that was
 * never resubmitted.
 */
export async function getBookingRevisionsService(
  bookingId: string,
  viewer:    BookingViewer,
): Promise<BookingRevision[]> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)
  return BookingModel.findRevisions(bookingId)
}

export async function updateDestinationService(
  destinationId: string,
  input: UpdateDestinationInput,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<BookingDestination> {
  await assertDestinationOwnership(destinationId, viewer)

  const destination = await BookingModel.updateDestination(destinationId, input)
  if (!destination) throw new Error(`Destination with ID ${destinationId} not found`)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'destination_updated',
    description: `Destination ${destinationId} updated`,

  })

  return destination
}

export async function updateDestinationStatusService(
  destinationId: string,
  status: string,
  viewer: BookingViewer,
  deliveredAt?: string,
  userId?: string | null,
): Promise<BookingDestination> {
  await assertDestinationOwnership(destinationId, viewer)

  const destination = await BookingModel.updateDestinationStatus(destinationId, status)
  if (!destination) throw new Error(`Destination with ID ${destinationId} not found`)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      `destination_${status}`,
    description: `Destination ${destinationId} marked as ${status}`,

  })

  return destination
}

/* ── Driver trip progress ──────────────────────────────────────────────────
 *
 * The driver app confirms each stop MANUALLY from the navigation map: pickup
 * done -> route continues to the drop-offs, each drop-off done, then the whole
 * booking marked done. These services are the write side of that flow. They
 * differ from the admin `updateBookingStatus`/`updateDestinationStatus` routes
 * in two ways: the caller must be the driver actually assigned to the booking
 * (admins bypass for support), and each transition is validated against the
 * stage before it, so a stop can't be confirmed out of order.
 *
 * All three are idempotent — re-sending a confirmation (the mobile offline
 * queue retries) returns the current record instead of failing.
 */

export interface DriverActor {
  userId?: string | null
  role?:   string | null
  /**
   * The Company Administrator or Operations Manager confirming a step from
   * Booking Management because the driver can't (phone stolen or dead). Acts
   * as the main driver, skips the 100 m gate and the photo; the reason is
   * recorded on the stop and in the audit log.
   */
  office?: { reason: string } | null
}

export async function assertDriverOnBooking(bookingId: string, actor: DriverActor): Promise<BookingWithRelations> {
  return (await driverSeatOnBooking(bookingId, actor)).booking
}

/**
 * The same check, plus which seat the driver holds. Admins count as the main
 * driver: they act on any booking for support or correction.
 */
export async function driverSeatOnBooking(
  bookingId: string,
  actor: DriverActor,
): Promise<{ booking: BookingWithRelations; seat: 'lead' | 'second' }> {
  const booking = await BookingModel.findById(bookingId)
  if (!booking) throw new Error(`Booking with ID ${bookingId} not found`)

  if (actor.role === 'admin' || actor.office) return { booking, seat: 'lead' }

  const seat = actor.userId ? await BookingModel.driverCrewRole(bookingId, actor.userId) : null
  if (!seat) throw new Error('You are not assigned to this booking')

  return { booking, seat }
}

/**
 * For every write a driver makes on the trip — pickup, stops, proof photos,
 * finishing, the vehicle's return. Since 2026-11-21 the main and the second
 * driver have the same buttons (either may be the one holding a free phone);
 * what keeps that safe is checked per write, not by seat: membership read now
 * (a replaced driver is refused), the 100 m stop check and proof photo, the
 * "phone is with the truck" check on loading and drop-offs
 * (crew-presence.ts), first-confirmation-wins on every stop, and who did it on
 * every record (confirmed_by + the audit log).
 */
export async function assertCrewDriverOnBooking(bookingId: string, actor: DriverActor): Promise<BookingWithRelations> {
  const { booking } = await driverSeatOnBooking(bookingId, actor)
  return booking
}

/**
 * Pickup confirmed by the driver: the booking moves to `in_transit`.
 * `proofPhotoUrl` is the photo taken at the origin and is required — a stop
 * can't be confirmed without proof.
 */
export async function driverConfirmPickupService(
  bookingId: string,
  proofPhotoUrl: string,
  actor: DriverActor,
  earlyStart = false,
  position?: StopProofPosition | null,
): Promise<BookingWithRelations> {
  const booking = await assertCrewDriverOnBooking(bookingId, actor)

  // Already loaded (a queue retry), or long past it. 'in_transit' alone no longer
  // means loaded: Start Navigation puts the booking there on the way TO the pickup.
  if (booking.pickup_proof_photo_url || booking.status === 'delivered' || booking.status === 'completed' || booking.status === 'failed') return booking
  if (booking.status !== 'assigned' && booking.status !== 'in_transit') {
    throw new Error(`Cannot confirm pickup while the booking is '${booking.status}'`)
  }
  if (!proofPhotoUrl) {
    throw new Error('A proof-of-pickup photo is required to confirm the pickup')
  }
  // The Fleet Manager pulled the vehicle after it was assigned.
  await assertBookingVehicleInService(bookingId)

  // A pickup stamps the booking `in_transit` and starts the proof trail every
  // drop-off hangs off, so it must not land days before the job is due. The app
  // gates this too, but a device clock is the driver's to set — this is the
  // check that actually holds. Starting early stays possible when the driver
  // deliberately overrides it, and that decision is recorded below.
  const early = isBeforeScheduledDay(booking.schedule_date)
  // In transit = the early start was already decided at Start Navigation (see
  // recordTripLoaded); only a booking still Assigned is refused.
  if (early && !earlyStart && booking.status === 'assigned') {
    throw new Error(
      `Cannot confirm pickup before the scheduled day — this booking is scheduled for ${booking.schedule_date}.`,
    )
  }

  // Confirmed on site, or confirmed elsewhere for a stated reason. Runs after
  // the schedule and proof checks so the driver is told about one problem at a
  // time, and before anything is written so a refused confirmation leaves the
  // booking exactly as it was.
  const fence = assertStopProximity(
    stopCoordinates((booking as any).origin_latitude, (booking as any).origin_longitude),
    position,
    'pickup point',
  )

  // Settles the crew under the booking row lock and moves the booking to
  // 'in_transit' if Start Navigation has not already — see claimDeliveryStart.
  await claimDeliveryStart(bookingId, actor)
  const won = await BookingModel.setPickupProof(bookingId, proofPhotoUrl, position, fence)
  const updated = await BookingModel.findById(bookingId)
  if (!updated) throw new Error('Failed to update booking status')
  // The other driver's phone confirmed the pickup a moment earlier: their
  // photo stands, and the pickup is already logged under their name.
  if (!won) return updated

  if (fence.override_reason) {
    logEvent({
      user_id:     actor.userId,
      log_type:    'booking',
      action:      'driver_pickup_confirmed_off_site',
      description: `Driver confirmed pickup for booking ${bookingRef(updated)} about ${fence.distance_m} m from the origin — reason given: ${fence.override_reason}`,
    })
  }

  logEvent({
    user_id:     actor.userId,
    log_type:    'booking',
    action:      early ? 'driver_pickup_confirmed_early' : 'driver_pickup_confirmed',
    description: early
      ? `Driver confirmed pickup for booking ${bookingRef(updated)} EARLY — scheduled for ${booking.schedule_date}; booking is in transit`
      : `Driver confirmed pickup for booking ${bookingRef(updated)}; booking is in transit`,
  })

  return updated
}

/**
 * One drop-off confirmed by the driver. `proofPhotoUrl` is the photo taken at
 * that drop-off and is required.
 */
export async function driverConfirmDeliveryService(
  bookingId: string,
  destinationId: string,
  proofPhotoUrl: string,
  actor: DriverActor,
  position?: StopProofPosition | null,
): Promise<BookingDestination> {
  const booking      = await assertCrewDriverOnBooking(bookingId, actor)
  const destinations = await BookingModel.findDestinationsByBookingId(bookingId) ?? []
  const destination  = destinations.find((d) => d.destination_id === destinationId)

  if (!destination) {
    throw new Error(`Destination with ID ${destinationId} not found on this booking`)
  }
  if (destination.status === 'delivered') return destination
  const loaded = booking.status === 'delivered' || booking.status === 'completed' ||
    (booking.status === 'in_transit' && !!booking.pickup_proof_photo_url)
  if (!loaded) {
    throw new Error('Confirm the pickup before marking a drop-off as delivered')
  }
  await assertNoPendingLoadTransfer(bookingId)
  if (!proofPhotoUrl) {
    throw new Error('A proof-of-delivery photo is required to confirm this drop-off')
  }

  const fence = assertStopProximity(
    stopCoordinates(destination.latitude, destination.longitude),
    position,
    'drop-off',
  )

  const updated = await BookingModel.updateDestinationStatus(
    destinationId, 'delivered', proofPhotoUrl, position, fence,
  )
  if (!updated) throw new Error(`Destination with ID ${destinationId} not found`)

  logEvent({
    user_id:     actor.userId,
    log_type:    'booking',
    action:      'driver_delivery_confirmed',
    description: `Driver marked destination ${destinationId} of booking ${bookingRef(booking)} as delivered`,
  })

  if (fence.override_reason) {
    logEvent({
      user_id:     actor.userId,
      log_type:    'booking',
      action:      'driver_delivery_confirmed_off_site',
      description: `Driver confirmed drop-off ${destinationId} of booking ${bookingRef(booking)} about ${fence.distance_m} m away — reason given: ${fence.override_reason}`,
    })
  }

  // The remaining route just lost a stop, so every cached arrival time after it
  // is wrong by however long the driver spent at this bay. Clearing the stamp
  // makes the next position ping buy a fresh estimate. Fire-and-forget: a stale
  // ETA is not worth failing a confirmed delivery over.
  void invalidateEta(bookingId).catch(() => {})

  // The last stop closes the job. The driver used to have to tap "mark delivery
  // as done" as a separate step, so a booking whose every drop-off was confirmed
  // sat in 'in_transit' until they did — and if they closed the app first, it
  // sat there indefinitely, holding the driver and vehicle out of the pool.
  // Confirming the final drop-off IS finishing the delivery, so it says so.
  await completeBookingIfAllStopsDone(bookingId, actor)

  return updated
}

/**
 * Close the booking when no drop-off is still outstanding.
 *
 * Best effort, and deliberately silent when there is anything left to do: it
 * runs on every drop-off confirmation, and only the last one finishes the job.
 * A failure here must not fail the driver's confirmation — the stop is already
 * recorded, and the explicit completion endpoint still exists to finish it.
 */
async function completeBookingIfAllStopsDone(bookingId: string, actor: DriverActor): Promise<void> {
  try {
    const destinations = await BookingModel.findDestinationsByBookingId(bookingId) ?? []
    if (destinations.length === 0) return

    const outstanding = destinations.filter((d) => d.status !== 'delivered' && d.status !== 'failed')
    if (outstanding.length > 0) return

    await driverCompleteBookingService(bookingId, actor)
  } catch (err) {
    // A booking that cannot close stays In Transit with its crew held, so it
    // must reach System Logs, not only the server console.
    console.error('[booking] could not auto-complete booking', bookingId, err)
    logSystemError('booking.auto_complete', 'server_error', err, { booking_id: bookingId })
  }
}

/** Whole delivery marked done — only once every drop-off has been confirmed. */
export async function driverCompleteBookingService(
  bookingId: string,
  actor: DriverActor,
): Promise<BookingWithRelations> {
  const booking = await assertCrewDriverOnBooking(bookingId, actor)

  if (booking.status === 'delivered' || booking.status === 'completed' || booking.status === 'failed') return booking
  if (booking.status !== 'in_transit') {
    throw new Error(`Cannot complete a booking that is '${booking.status}'`)
  }

  const destinations = await BookingModel.findDestinationsByBookingId(bookingId) ?? []
  if (destinations.length === 0) {
    throw new Error('Booking has no destinations to deliver')
  }
  const remaining = destinations.filter((d) => d.status !== 'delivered' && d.status !== 'failed')
  if (remaining.length > 0) {
    throw new Error(`${remaining.length} drop-off(s) still pending — confirm every drop-off before completing`)
  }

  // Nothing arrived anywhere (user 2026-11-14): the booking ends Failed, not
  // Delivered. Final like Cancelled: the client isn't asked to confirm, it never
  // auto-completes, and the office follows up with them. One drop-off
  // delivered = Delivered (with the "Partly failed" tag), as couriers do.
  if (!destinations.some((d) => d.status === 'delivered')) {
    const failed = await BookingModel.markFailed(bookingId)
    if (!failed) throw new Error('Failed to update booking status')
    if (failed.status !== 'failed') return failed // someone else closed it first
    const reason = actor.office?.reason ?? null
    logEvent({
      user_id:     actor.userId,
      log_type:    'booking',
      action:      'booking_failed',
      description: `No drop-off on booking ${bookingRef(failed)} was delivered; the booking ended Failed` +
        (reason ? `. ${reason}` : ''),
    })
    // The office's "Report a problem" sends its own notices (it knows which
    // part of its note the client may read); this path covers the driver's own
    // failed drop-offs closing the booking.
    if (!actor.office) {
      void notifyStage('delivery_failed', failed)
      void notifyStage('delivery_failed_staff', failed)
    }
    await BookingModel.settleDelivery(bookingId, 'failed')
    // The truck still went out: driver and vehicle stay held until it is back
    // at the parking (driverConfirmFleetReturnService frees them).
    return failed
  }

  // The driver's part is done, but completion is the client's call: the booking
  // waits at 'delivered' for their confirmation (or the 3-day auto-complete).
  const updated = await BookingModel.markDelivered(bookingId)
  if (!updated) throw new Error('Failed to update booking status')

  logEvent({
    user_id:     actor.userId,
    log_type:    'booking',
    action:      'driver_booking_delivered',
    description: `Driver finished every drop-off on booking ${bookingRef(updated)}; awaiting the client's confirmation`,
  })
  void notifyStage('delivery_confirm', updated)
  void emailDeliveryConfirm(updated, AUTO_COMPLETE_DAYS)

  // Close the delivery record. The driver and vehicle stay held ('assigned' /
  // 'in_use'): they are still at the last drop-off, and only the "back at the
  // parking" confirmation frees them (driverConfirmFleetReturnService).
  await BookingModel.settleDelivery(bookingId, 'delivered')

  return updated
}

export async function deleteDestinationService(
  destinationId: string,
  viewer: BookingViewer,
  userId?: string | null,
): Promise<boolean> {
  // `removeDestination` reports success even when nothing matched, so without
  // this a client deleting a foreign stop got a silent 200. Now they get a 404.
  await assertDestinationOwnership(destinationId, viewer)

  const result = await BookingModel.removeDestination(destinationId)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'destination_deleted',
    description: `Destination ${destinationId} deleted`,

  })

  return result
}

export async function getCargoItemsByBookingService(bookingId: string): Promise<BookingCargoItem[]> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  return await BookingModel.findCargoItemsByBookingId(bookingId) ?? []
}

export async function upsertCargoItemService(
  bookingId: string,
  item: Partial<BookingCargoItem> & { item_id?: string },
  userId?: string | null,
): Promise<BookingCargoItem> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)

  const result = await BookingModel.upsertCargoItem(bookingId, item)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      item.item_id ? 'cargo_item_updated' : 'cargo_item_created',
    description: `Cargo item ${result.item_id} upserted for booking ${bookingRef(existing)}`,

  })

  return result
}

export async function deleteCargoItemService(
  itemId: string,
  userId?: string | null,
): Promise<boolean> {
  const result = await BookingModel.removeCargoItem(itemId)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'cargo_item_deleted',
    description: `Cargo item ${itemId} deleted`,

  })

  return result
}

/* ── Completion: the client's call ────────────────────────────────────────── */

/** Days after delivery before an unconfirmed, undisputed booking completes itself. */
export const AUTO_COMPLETE_DAYS = 3

/**
 * Confirm a delivered booking is complete. Only the client can: staff cannot
 * confirm on their behalf (they mark a reported problem resolved instead, see
 * resolveDeliveryIssueService). A client with an open report can still
 * confirm, which withdraws it.
 */
export async function confirmCompletionService(
  bookingId: string,
  viewer:    BookingViewer,
  userId?:   string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)

  if (viewer.role !== 'client') {
    throw new Error('Only the client can confirm their booking is complete')
  }
  if (existing.status === 'completed') return existing
  if (existing.status !== 'delivered') {
    throw new Error(`Cannot confirm completion while the booking is '${existing.status}' — the driver has not finished yet`)
  }

  const done    = await BookingModel.markCompleted(bookingId, { by: userId ?? null, role: viewer.role, auto: false })
  const booking = (await BookingModel.findById(bookingId)) ?? existing
  if (!done) return booking // already completed (a double click, or the auto-complete)

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_completion_confirmed_by_client',
    description: `Client confirmed booking ${bookingRef(booking)} is complete`,
  })

  return booking
}

/** Who may mark a client's reported problem resolved. */
const ISSUE_RESOLVERS = new Set(['admin', 'operations_manager'])

/**
 * Staff mark the problem the client reported as resolved. The booking stays
 * 'delivered' — completion is still the client's call — but the auto-complete
 * clock restarts: the client has a fresh 3 days to confirm or report again.
 */
export async function resolveDeliveryIssueService(
  bookingId: string,
  note:      string,
  viewer:    BookingViewer,
  userId?:   string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)

  if (!ISSUE_RESOLVERS.has(viewer.role)) {
    throw new Error('Only the Company Administrator or the Operations Manager can resolve a reported problem')
  }
  if (existing.status !== 'delivered') {
    throw new Error(`Cannot resolve a problem on a booking that is '${existing.status}'`)
  }
  const issue = existing as { client_issue_reported_at?: string | null; client_issue_resolved_at?: string | null }
  if (!issue.client_issue_reported_at) {
    throw new Error('Cannot resolve: the client has not reported a problem on this booking')
  }
  if (issue.client_issue_resolved_at) return existing

  // What was done about it goes to the client, so it is required.
  const remarks = note.trim()
  if (remarks.length < 5) throw new Error('Cannot resolve without remarks: write what was done about the problem')

  const done    = await BookingModel.resolveClientIssue(bookingId, userId ?? null, remarks)
  const booking = (await BookingModel.findById(bookingId)) ?? existing
  if (!done) return booking // resolved by someone else first

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_delivery_issue_resolved',
    description: `Problem reported on booking ${bookingRef(booking)} marked resolved (${remarks}); the client has ${AUTO_COMPLETE_DAYS} days to confirm`,
  })
  void notifyStage('delivery_issue_resolved', booking, { reason: remarks })

  return booking
}

/**
 * The client says the delivery is not right. The booking stays 'delivered'
 * (auto-complete is held) and operations is told so someone follows up.
 */
export async function reportDeliveryIssueService(
  bookingId: string,
  note:      string,
  viewer:    BookingViewer,
  userId?:   string | null,
): Promise<BookingWithRelations> {
  const existing = await BookingModel.findById(bookingId)
  if (!existing) throw new Error(`Booking with ID ${bookingId} not found`)
  assertBookingOwnership(existing, viewer)

  if (viewer.role !== 'client') {
    throw new Error('Only the client can report a problem with their delivery')
  }
  if (existing.status !== 'delivered') {
    throw new Error(`A problem can only be reported on a delivered booking (this one is '${existing.status}')`)
  }

  const clean   = note.trim()
  const booking = (await BookingModel.reportClientIssue(bookingId, clean, userId ?? null)) ?? existing

  logEvent({
    user_id:     userId,
    log_type:    'booking',
    action:      'booking_delivery_issue_reported',
    description: `Client reported a problem with booking ${bookingRef(booking)}: ${clean}`,
  })
  void notifyStage('delivery_issue', booking, { reason: clean })

  return booking
}

/** The scheduler's auto-complete. No actor: recorded as automatic. */
export async function autoCompleteBookingService(bookingId: string): Promise<boolean> {
  const done = await BookingModel.markCompleted(bookingId, { by: null, role: null, auto: true })
  if (!done) return false
  const ref = await bookingRefById(bookingId)
  // No person did this: it is the scheduler's record (system log, not audit).
  logSystem({
    log_level:  'info',
    event_type: 'cron_job',
    source:     'completion.scheduler',
    message:    `Booking ${ref} completed automatically — no confirmation or problem report within ${AUTO_COMPLETE_DAYS} days of delivery`,
    metadata:   { action: 'booking_auto_completed', booking_id: bookingId },
  })
  return true
}
