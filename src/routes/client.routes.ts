import { Router } from 'express'
import { validate }                from '../middlewares/validate.middleware.js'
import { authenticate, authorize } from '../middlewares/auth.middleware.js'
import { authenticatedLimiter, trackingLimiter } from '../middlewares/rateLimit.middleware.js'
import { requireModule, requireModuleFlag } from '../middlewares/moduleAccess.middleware.js'
import { attachClientScope, attachDriverScope }       from '../middlewares/clientScope.middleware.js'
import {
  createBookingSchema,
  resubmitBookingSchema,
  cancelPendingBookingSchema,
  updateBookingSchema,
  updateBookingStatusSchema,
  updateDestinationSchema,
  updateDestinationStatusSchema,
  gmReviewSchema,
  reportDeliveryIssueSchema,
} from '../schema/client/booking.schema.js'
import * as BookingController from '../controllers/client/booking.controller.js'
import * as TrackingController from '../controllers/driver/tracking.controller.js'
import { requireGmApprover } from '../middlewares/gmApprover.middleware.js'
import { lockGuard, writeSignal, fromParam, bookingOfDestination } from '../lib/record-lock.js'
import { requireOpenContract } from '../middlewares/contract.middleware.js'

const router = Router()

const isAdmin  = authorize('admin', 'client')
const isClient = authorize('client')
// Setting a booking's status by hand and editing its drop-offs: the Company
// Administrator's desk only. These used isAdmin above, which admits clients, so a
// client could approve their own booking past the General Manager, jump it to
// Assigned / In Transit, or mark a drop-off delivered with no proof (security
// fix 2026-11-19). The client portal never called them: it confirms, reports,
// resubmits and closes through its own routes below.
const isCompanyAdmin = authorize('admin')

// All staff roles that share the booking-management view (read access). The view
// itself filters what each role sees (e.g. ops sees approved, fleet sees assigned).
const canViewBookings = authorize(
  'admin', 'client', 'driver',
  'general_manager', 'operations_manager', 'fleet_manager',
)

// The whole-list and per-client reads. Drivers are left out: they have their own
// scoped list (/driver/:driverId), and these two return other people's
// bookings to anyone who is not a client.
const canListBookings = authorize(
  'admin', 'client',
  'general_manager', 'operations_manager', 'fleet_manager',
)

// Approval-stage gates: stage authority is inherent to the ROLE (not the
// booking-management module tier — fleet has no booking-management at all),
// so these are gated by role only.

// Booking write actions are governed by the booking-management module tier for
// managed staff (clients/drivers bypass; it_admin bypasses). Method picks the
// flag: PATCH -> can_edit, DELETE -> can_delete.
const canManageBooking = requireModule('booking-management')

// `authorize` settles WHAT ROLE you are; it says nothing about WHICH COMPANY you
// belong to. Without the line below a client could read, edit, cancel or delete
// any other company's booking by changing a uuid in the URL — the role check
// passes, and nothing downstream looked at ownership. `attachClientScope` pins
// the caller's own client_id from their session (never from the URL or body),
// and the service asserts against it. It returns immediately for every
// non-client role, so admin, GM, ops, fleet and the driver app are
// unaffected. Note that `canManageBooking` does NOT cover this: `client` is not
// a managed role, so requireModule waves it straight through.
router.get('/',                 authenticate, authenticatedLimiter, canListBookings, attachClientScope, BookingController.getAllBookings)
router.get('/client/:clientId', authenticate, authenticatedLimiter, isAdmin,  attachClientScope, BookingController.getBookingsByClient)
// A driver is pinned to their own id by attachDriverScope; staff may read any
// driver's day. Previously this had no role gate at all, so any authenticated
// user could read any driver's run sheet by changing the uuid.
router.get('/driver/:driverId', authenticate, authenticatedLimiter, canViewBookings, attachDriverScope, BookingController.getBookingsByDriver)

// Every truck on the road, for the staff fleet map. Staff with Transit Tracking
// only — never a client (other companies' trucks) or a driver (other drivers).
// Declared before '/:id' so 'fleet' is never read as a booking id.
const canViewFleet = authorize('admin', 'general_manager', 'operations_manager', 'fleet_manager')
router.get('/fleet/live-positions', authenticate, trackingLimiter, canViewFleet, requireModule('transit-tracking'), TrackingController.getFleetPositions)

// The key in a web address (202611-00193) → booking_id. Declared before '/:id'.
router.get('/resolve/:ref',     authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.resolveBookingReference)

// attachDriverScope: a driver may open only bookings they are crewed on.
router.get('/:id',             authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.getBookingById)
router.get('/:id/destinations', authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.getDestinationsByBooking)
// The client's transaction history: their attachments, every proof photo, and
// approved staff paperwork. Same scoping as the booking read above.
router.get('/:id/timeline',     authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.getBookingTimeline)
router.get('/:id/documents',    authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.getBookingDocuments)
// Old vs resubmitted values of a booking the client corrected after a rejection.
router.get('/:id/revisions',    authenticate, authenticatedLimiter, canViewBookings, attachClientScope, attachDriverScope, BookingController.getBookingRevisions)

// Where the truck is now. The map subscribes to a realtime channel for updates;
// this serves the first paint and the fallback poll when that channel is down,
// so it is on `trackingLimiter` rather than the shared budget — a client sitting
// on the page with a broken socket polls it every 30 s.
router.get('/:id/live-position', authenticate, trackingLimiter, canViewBookings, attachClientScope, attachDriverScope, TrackingController.getLivePosition)

router.post('/',                authenticate, authenticatedLimiter, isClient, attachClientScope, requireOpenContract, validate(createBookingSchema),       BookingController.createBooking)
router.patch('/:id',            authenticate, authenticatedLimiter, isClient, attachClientScope, requireOpenContract, writeSignal('booking', fromParam('id')), validate(updateBookingSchema),       BookingController.updateBooking)
// A booking 8338 turned down goes back to the client: they correct and resubmit
// it (it re-enters the General Manager's queue), or cancel it for good.
// writeSignal, not lockGuard, on the client's own writes: a staff member who
// only has the booking open in Booking Management holds its lock, and that must
// not stop the client resubmitting, editing or closing it. Each write re-checks
// the booking's state in its own SQL and bumps review_version, so a staff
// decision landing at the same moment gets a 409 instead of overwriting it.
// DELETE keeps lockGuard: its delete has no such guard (no screen calls it).
// The whole booking, while it still waits for the General Manager (same body as resubmit).
router.post('/:id/edit',        authenticate, authenticatedLimiter, isClient, attachClientScope, requireOpenContract, writeSignal('booking', fromParam('id')), validate(resubmitBookingSchema), BookingController.editPendingBooking)
router.post('/:id/resubmit',   authenticate, authenticatedLimiter, isClient, attachClientScope, requireOpenContract, writeSignal('booking', fromParam('id')), validate(resubmitBookingSchema), BookingController.resubmitBooking)
router.post('/:id/close',       authenticate, authenticatedLimiter, isClient, attachClientScope, writeSignal('booking', fromParam('id')), BookingController.closeRejectedBooking)
// The client cancels their own booking while it still waits for approval
// (user 2026-12-07); an approved one is final. No requireOpenContract: taking
// work away is always allowed.
router.post('/:id/cancel',      authenticate, authenticatedLimiter, isClient, attachClientScope, writeSignal('booking', fromParam('id')), validate(cancelPendingBookingSchema), BookingController.cancelPendingBooking)
router.patch('/:id/status',     authenticate, authenticatedLimiter, isCompanyAdmin, attachClientScope, canManageBooking, lockGuard('booking', fromParam('id')), validate(updateBookingStatusSchema), BookingController.updateBookingStatus)
router.delete('/:id',           authenticate, authenticatedLimiter, isClient, attachClientScope, lockGuard('booking', fromParam('id')), BookingController.deleteBooking)

// Approval workflow: the GM is the only gate. Once approved, operations picks a
// vehicle and driver through POST /admin/assignments/:bookingId, which notifies
// the driver and the fleet manager — there is no separate fleet approval step.
//
// `requireGmApprover` admits the general manager, admins, and any user the IT
router.patch('/:id/gm-review', authenticate, authenticatedLimiter, requireGmApprover, canManageBooking, lockGuard('booking', fromParam('id')), validate(gmReviewSchema), BookingController.gmReview)

// Completion is the client's call once the driver has finished, and only
// theirs: staff cannot confirm on the client's behalf. A problem the client
// reports holds the auto-complete until the Company Administrator or Operations
// Manager marks it resolved, which gives the client a fresh 3 days. No
// lockGuard on these: each is a single guarded transition, and a staff member
// merely viewing the booking must not lock the client out of confirming it.
router.post('/:id/confirm-completion', authenticate, authenticatedLimiter, authorize('client'), attachClientScope, BookingController.confirmCompletion)
router.post('/:id/resolve-issue',      authenticate, authenticatedLimiter, authorize('admin', 'operations_manager'), requireModuleFlag('booking-management', 'can_edit'), BookingController.resolveDeliveryIssue)
router.post('/:id/report-issue',       authenticate, authenticatedLimiter, authorize('client'), attachClientScope, validate(reportDeliveryIssueSchema), BookingController.reportDeliveryIssue)

// Drop-off edits: Company Administrator only (see isCompanyAdmin). attachClientScope
// stays as a second lock should a client role ever be let back in.
router.patch('/destinations/:destinationId',        authenticate, authenticatedLimiter, isCompanyAdmin, attachClientScope, canManageBooking, lockGuard('booking', bookingOfDestination('destinationId')), validate(updateDestinationSchema),       BookingController.updateDestination)
router.patch('/destinations/:destinationId/status', authenticate, authenticatedLimiter, isCompanyAdmin, attachClientScope, canManageBooking, lockGuard('booking', bookingOfDestination('destinationId')), validate(updateDestinationStatusSchema), BookingController.updateDestinationStatus)
router.delete('/destinations/:destinationId',       authenticate, authenticatedLimiter, isCompanyAdmin, attachClientScope, canManageBooking, lockGuard('booking', bookingOfDestination('destinationId')), BookingController.deleteDestination)

export default router