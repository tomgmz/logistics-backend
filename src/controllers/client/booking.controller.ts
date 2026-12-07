import { pausedRefusal, sendPausedRefusal } from '../../services/driver/pause-guard.js'
import { Request, Response } from 'express'
import { getRequestMeta, param } from '../../lib/controller-utils.js'
import { statusOf } from '../../lib/http-error.js'
import {
  getAllBookingsService,
  getAllBookingsPaginatedService,
  getBookingByIdService,
  getBookingsByClientService,
  getBookingsByDriverService,
  createBookingService,
  updateBookingService,
  updateBookingStatusService,
  deleteBookingService,
  resubmitBookingService,
  editPendingBookingService,
  closeRejectedBookingService,
  cancelPendingBookingService,
  gmReviewService,
  confirmCompletionService,
  resolveDeliveryIssueService,
  reportDeliveryIssueService,
  getDestinationsByBookingService,
  getBookingDocumentsService,
  getBookingRevisionsService,
  updateDestinationService,
  updateDestinationStatusService,
  driverConfirmPickupService,
  driverConfirmDeliveryService,
  driverCompleteBookingService,
  deleteDestinationService,
  getCargoItemsByBookingService,
  upsertCargoItemService,
  deleteCargoItemService,
  type BookingViewer,
} from '../../services/client/booking.service.js'
import {
  StopTooFarError,
  STOP_PROOF_RADIUS_M,
  type StopProofPosition,
} from '../../lib/stop-geofence.js'
import { bookingTimeline } from '../../services/client/milestone.service.js'
import { bookingIdByReference } from '../../lib/booking-ref.js'

/**
 * Who is asking, for the ownership checks in the service.
 *
 * `clientId` is put on the request by `attachClientScope`, `driverId` by
 * `attachDriverScope`. The role defaults to 'client' so a request that somehow
 * arrives without a user — or a route wired without that middleware — fails
 * closed to empty results and 404s rather than falling through as staff.
 *
 * `driverId` must be carried here: `getBookingsByDriverService` pins a driver
 * to their own id and refuses to fall back to the URL, so leaving it off the
 * viewer scoped every driver to nothing and returned an empty run sheet.
 */
function viewerFrom(req: Request): BookingViewer {
  return {
    role:     req.user?.role ?? 'client',
    clientId: req.clientId ?? null,
    driverId: req.driverId ?? null,
  }
}

export const getAllBookings = async (req: Request, res: Response) => {
  try {
    const pageRaw  = req.query.page
    const limitRaw = req.query.limit
    const page     = pageRaw  != null && pageRaw  !== '' ? parseInt(String(pageRaw),  10) : NaN
    const limit    = limitRaw != null && limitRaw !== '' ? parseInt(String(limitRaw), 10) : NaN

    if (Number.isFinite(page) && Number.isFinite(limit) && limit > 0 && page > 0) {
      const status = typeof req.query.status === 'string' ? req.query.status : 'all'
      const search = typeof req.query.search === 'string' ? req.query.search : ''
      const dateFrom = typeof req.query.date_from === 'string' ? req.query.date_from : null
      const dateTo   = typeof req.query.date_to   === 'string' ? req.query.date_to   : null
      const order    = req.query.order === 'schedule' ? 'schedule' : 'created'
      const reverse  = req.query.reverse === '1' || req.query.reverse === 'true'
      const result = await getAllBookingsPaginatedService({ page, limit, status, search, dateFrom, dateTo, order, reverse }, viewerFrom(req))
      return res.status(200).json({ status: 'success', data: result.data, meta: result.meta })
    }

    const bookings = await getAllBookingsService(viewerFrom(req))
    res.status(200).json({ status: 'success', data: bookings })
  } catch (error: any) {
    res.status(500).json({ status: 'error', message: error.message })
  }
}

export const getBookingById = async (req: Request, res: Response) => {
  try {
    const booking = await getBookingByIdService(param(req.params.id), viewerFrom(req))
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

/**
 * A booking's internal id from the key in a web address (`202611-00193`).
 * Same readers and checks as opening the booking, so a reference the viewer
 * may not see answers 404, the same as one that doesn't exist.
 */
export const resolveBookingReference = async (req: Request, res: Response) => {
  try {
    const id = await bookingIdByReference(param(req.params.ref))
    if (!id) return res.status(404).json({ status: 'error', message: 'Booking not found' })
    const booking = await getBookingByIdService(id, viewerFrom(req))
    res.status(200).json({
      status: 'success',
      data: { booking_id: booking.booking_id, reference_number: booking.reference_number },
    })
  } catch (error: any) {
    const status = String(error?.message ?? '').includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: status === 404 ? 'Booking not found' : error.message })
  }
}

/**
 * The times at each stop (arrival, docking, start, finish, departure) and the
 * total loaded per run. Same readers as the booking itself — the client, its
 * crew, staff — checked by reading the booking first. Staff correction notes
 * are left out here; staff read them from the admin route.
 */
export const getBookingTimeline = async (req: Request, res: Response) => {
  try {
    const id = param(req.params.id)
    await getBookingByIdService(id, viewerFrom(req))
    res.status(200).json({ status: 'success', data: await bookingTimeline(id) })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getBookingsByClient = async (req: Request, res: Response) => {
  try {
    const bookings = await getBookingsByClientService(param(req.params.clientId), viewerFrom(req))
    res.status(200).json({ status: 'success', data: bookings })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getBookingsByDriver = async (req: Request, res: Response) => {
  try {
    const bookings = await getBookingsByDriverService(param(req.params.driverId), viewerFrom(req))
    res.status(200).json({ status: 'success', data: bookings })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const createBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await createBookingService(req.body, viewerFrom(req), userId)
    res.status(201).json({ status: 'success', data: booking })
  } catch (error: any) {
    // The service says what each rule is worth; anything untyped is a real fault.
    res.status(statusOf(error)).json({ status: 'error', message: error.message })
  }
}

export const updateBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await updateBookingService(param(req.params.id), req.body, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const status = statusOf(error, 0) || (error.message.includes('not found')
      ? 404
      : error.message.includes('scheduled at least') || error.message.includes('more than 1 month')
        ? 400
        : 500)
    res.status(status).json({ status: 'error', message: error.message })
  }
}

// The client changes the whole booking while it still waits for the General Manager.
export const editPendingBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await editPendingBookingService(param(req.params.id), req.body, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    res.status(statusOf(error)).json({ status: 'error', message: error.message })
  }
}

// The client's two answers to a rejection: correct it and send it back for
// review, or let it go.
export const resubmitBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await resubmitBookingService(param(req.params.id), req.body, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    res.status(statusOf(error)).json({ status: 'error', message: error.message })
  }
}

export const closeRejectedBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await closeRejectedBookingService(param(req.params.id), viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    res.status(statusOf(error)).json({ status: 'error', message: error.message })
  }
}

export const cancelPendingBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await cancelPendingBookingService(
      param(req.params.id), { reason: req.body.reason ?? null, note: req.body.note ?? null }, viewerFrom(req), userId,
    )
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    res.status(statusOf(error)).json({ status: 'error', message: error.message })
  }
}

export const updateBookingStatus = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await updateBookingStatusService(
      param(req.params.id), req.body.status, viewerFrom(req), userId, req.body.rejection_reason, req.body.approval_remarks,
      req.body.expected_version, req.body.rejection_fields,
    )
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const isNotFound   = error.message.includes('not found')
    const isBadRequest = error.message.includes('Cannot change status')
    res.status(statusOf(error, 0) || (isNotFound ? 404 : isBadRequest ? 400 : 500)).json({ status: 'error', message: error.message })
  }
}

export const deleteBooking = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    await deleteBookingService(param(req.params.id), viewerFrom(req), userId)
    res.status(200).json({ status: 'success', message: 'Booking deleted successfully' })
  } catch (error: any) {
    const isNotFound   = error.message.includes('not found')
    const isBadRequest = error.message.includes("Cannot delete")
    res.status(isNotFound ? 404 : isBadRequest ? 400 : 500).json({ status: 'error', message: error.message })
  }
}

export const gmReview = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await gmReviewService(param(req.params.id), req.body, userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const status = statusOf(error, 0) || (error.message.includes('not found') ? 404
      : error.message.includes('required') ? 400 : 500)
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getDestinationsByBooking = async (req: Request, res: Response) => {
  try {
    const destinations = await getDestinationsByBookingService(param(req.params.id), viewerFrom(req))
    res.status(200).json({ status: 'success', data: destinations })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getBookingDocuments = async (req: Request, res: Response) => {
  try {
    const documents = await getBookingDocumentsService(param(req.params.id), viewerFrom(req))
    res.status(200).json({ status: 'success', data: documents })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getBookingRevisions = async (req: Request, res: Response) => {
  try {
    const revisions = await getBookingRevisionsService(param(req.params.id), viewerFrom(req))
    res.status(200).json({ status: 'success', data: revisions })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const updateDestination = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const destination = await updateDestinationService(param(req.params.destinationId), req.body, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: destination })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const updateDestinationStatus = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const { status }     = req.body
    const deliveredAt    = status === 'delivered' ? new Date().toISOString() : undefined
    const destination    = await updateDestinationStatusService(param(req.params.destinationId), status, viewerFrom(req), deliveredAt, userId)
    res.status(200).json({ status: 'success', data: destination })
  } catch (error: any) {
    const httpStatus = error.message.includes('not found') ? 404 : 500
    res.status(httpStatus).json({ status: 'error', message: error.message })
  }
}

/* ── Driver trip progress (mobile navigation screen) ───────────────────── */

// Shared HTTP mapping for the three driver confirmations: 403 when the caller
// isn't the assigned driver, 404 for a missing booking/destination, 409 when the
// stop is confirmed out of order, 500 otherwise.
function driverProgressStatus(message: string): number {
  // No longer the main driver (office swap): 410 so the phone's queue drops it.
  if (message.includes('Only the main driver')) return 410
  if (message.includes('not assigned'))  return 403
  if (message.includes('not found'))     return 404
  if (message.includes('invalid input syntax for type uuid')) return 400
  if (
    message.includes('Cannot ') ||
    message.includes('Confirm the pickup') ||
    message.includes('Confirm the load transfer') ||
    message.includes('still pending') ||
    message.includes('no destinations') ||
    message.includes('taken out of service')
  ) return 409
  return 500
}

function driverActor(req: Request) {
  const { userId } = getRequestMeta(req)
  return { userId, role: req.user?.role ?? null }
}

/**
 * The position the app captured when the driver confirmed the stop.
 *
 * Returns null when the phone had no fix, which the geofence treats as its own
 * case — the driver is told the location could not be read rather than being
 * quietly let through or shown a distance of zero.
 */
function stopProofPosition(req: Request): StopProofPosition | null {
  // override_reason from an older app is ignored: drivers can't confirm from
  // outside the radius any more (removed 2026-11-14).
  const { latitude, longitude, accuracy_m } = req.body ?? {}
  const hasFix = typeof latitude === 'number' && typeof longitude === 'number'
  if (!hasFix) return null

  return {
    latitude,
    longitude,
    accuracy_m: typeof accuracy_m === 'number' ? accuracy_m : null,
  }
}

/**
 * A stop refused for being too far away answers 422: the request is well-formed
 * and the driver is who they say they are — it is the position that is wrong,
 * and the app has to tell them the distance rather than showing a generic error.
 */
function stopProofFailure(res: Response, error: any) {
  if (error instanceof StopTooFarError) {
    res.status(422).json({
      status:     'error',
      message:    error.message,
      code:       'STOP_TOO_FAR',
      distance_m: error.distance_m,
      radius_m:   STOP_PROOF_RADIUS_M,
    })
    return
  }
  res.status(driverProgressStatus(error.message)).json({ status: 'error', message: error.message })
}

export const driverConfirmPickup = async (req: Request, res: Response) => {
  try {
    // Paused by the office: no new progress (older single-trip route, same rule).
    const paused = await pausedRefusal({ bookingId: param(req.params.bookingId) }, req.body?.confirmed_at)
    if (paused) { sendPausedRefusal(res, paused); return }
    const booking = await driverConfirmPickupService(
      param(req.params.bookingId),
      req.body.proof_photo_url,
      driverActor(req),
      req.body.early_start === true,
      stopProofPosition(req),
    )
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    stopProofFailure(res, error)
  }
}

export const driverConfirmDelivery = async (req: Request, res: Response) => {
  try {
    const paused = await pausedRefusal({ bookingId: param(req.params.bookingId) }, req.body?.confirmed_at)
    if (paused) { sendPausedRefusal(res, paused); return }
    const destination = await driverConfirmDeliveryService(
      param(req.params.bookingId),
      param(req.params.destinationId),
      req.body.proof_photo_url,
      driverActor(req),
      stopProofPosition(req),
    )
    res.status(200).json({ status: 'success', data: destination })
  } catch (error: any) {
    stopProofFailure(res, error)
  }
}

export const driverCompleteBooking = async (req: Request, res: Response) => {
  try {
    const booking = await driverCompleteBookingService(param(req.params.bookingId), driverActor(req))
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    res.status(driverProgressStatus(error.message)).json({ status: 'error', message: error.message })
  }
}

export const deleteDestination = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    await deleteDestinationService(param(req.params.destinationId), viewerFrom(req), userId)
    res.status(200).json({ status: 'success', message: 'Destination deleted successfully' })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const getCargoItemsByBooking = async (req: Request, res: Response) => {
  try {
    const items = await getCargoItemsByBookingService(param(req.params.id))
    res.status(200).json({ status: 'success', data: items })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const upsertCargoItem = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const item = await upsertCargoItemService(param(req.params.id), req.body, userId)
    res.status(200).json({ status: 'success', data: item })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}

export const deleteCargoItem = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    await deleteCargoItemService(param(req.params.itemId), userId)
    res.status(200).json({ status: 'success', message: 'Cargo item deleted successfully' })
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500
    res.status(status).json({ status: 'error', message: error.message })
  }
}
/** The client confirms their delivered booking is complete. */
export const confirmCompletion = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await confirmCompletionService(param(req.params.id), viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const isNotFound  = error.message.includes('not found')
    const isForbidden = error.message.startsWith('Only ')
    const isBad       = error.message.startsWith('Cannot confirm')
    res.status(isNotFound ? 404 : isForbidden ? 403 : isBad ? 400 : 500).json({ status: 'error', message: error.message })
  }
}

/** Staff mark the client's reported problem resolved; the 3-day clock restarts. */
export const resolveDeliveryIssue = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const note    = typeof req.body?.note === 'string' ? req.body.note : ''
    const booking = await resolveDeliveryIssueService(param(req.params.id), note, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const isNotFound  = error.message.includes('not found')
    const isForbidden = error.message.startsWith('Only ')
    const isBad       = error.message.startsWith('Cannot resolve')
    res.status(isNotFound ? 404 : isForbidden ? 403 : isBad ? 400 : 500).json({ status: 'error', message: error.message })
  }
}

/** The client reports that a delivered booking is not right. */
export const reportDeliveryIssue = async (req: Request, res: Response) => {
  try {
    const { userId } = getRequestMeta(req)
    const booking = await reportDeliveryIssueService(param(req.params.id), req.body.note, viewerFrom(req), userId)
    res.status(200).json({ status: 'success', data: booking })
  } catch (error: any) {
    const isNotFound  = error.message.includes('not found')
    const isForbidden = error.message.startsWith('Only ')
    const isBad       = error.message.startsWith('A problem can only')
    res.status(isNotFound ? 404 : isForbidden ? 403 : isBad ? 400 : 500).json({ status: 'error', message: error.message })
  }
}
