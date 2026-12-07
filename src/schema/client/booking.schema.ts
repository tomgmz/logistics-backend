import { z } from 'zod'
import { MAX_DESTINATIONS_PER_BOOKING } from '../../lib/booking-limits.js'
import { REJECTION_FIELDS } from '../../lib/rejection-fields.js'
import { CLIENT_CANCEL_REASONS, CLIENT_CANCEL_NOTE_MAX } from '../../lib/client-cancel-reasons.js'

// The parts of the booking a rejection marks as wrong: only these may change
// when the client resubmits (lib/rejection-fields.ts).
const rejectionFieldsSchema = z.array(z.enum(REJECTION_FIELDS)).min(1).max(REJECTION_FIELDS.length)

export const createCargoItemSchema = z.object({
  commodity_id:   z.string().uuid().optional(),
  commodity_text: z.string().max(200).optional(),
  product_id:     z.string().uuid().optional(),
  product_text:   z.string().max(200).optional(),
  shc_id:         z.string().uuid().optional(),
  shc_text:       z.string().max(50).optional(),
  ashc_id:        z.string().uuid().optional(),
  ashc_text:      z.string().max(50).optional(),
  quantity:       z.number().positive().optional(),
  weight_kg:      z.number().min(0).optional(),
  volume_cbm:     z.number().min(0).optional(),
  length_cm:      z.number().min(0).optional(),
  width_cm:       z.number().min(0).optional(),
  height_cm:      z.number().min(0).optional(),
  // The unit the client typed the size in; the *_cm fields are always cm.
  dimension_unit: z.enum(['cm', 'm', 'in']).optional(),
  notes:          z.string().optional(),
  // Which drop-off this line is for, by the `sequence_order` the caller gave
  // that destination in this same request. Optional: a booking may still record
  // cargo against the trip as a whole.
  dropoff_sequence_order: z.number().int().positive().optional(),
}).refine(
  (d) => !(d.commodity_id && d.commodity_text),
  { message: 'Provide either commodity_id or commodity_text, not both' }
).refine(
  (d) => !(d.product_id && d.product_text),
  { message: 'Provide either product_id or product_text, not both' }
).refine(
  (d) => !(d.shc_id && d.shc_text),
  { message: 'Provide either shc_id or shc_text, not both' }
).refine(
  (d) => !(d.ashc_id && d.ashc_text),
  { message: 'Provide either ashc_id or ashc_text, not both' }
)

export const updateCargoItemSchema = createCargoItemSchema

export const createDestinationSchema = z.object({
  address:        z.string().min(1, 'Address is required'),
  sequence_order: z.number().int().positive(),
  notes:          z.string().optional(),
  longitude:      z.number().optional(),
  latitude:       z.number().optional(),
})

export const updateDestinationSchema = z.object({
  address:        z.string().min(1).optional(),
  sequence_order: z.number().int().positive().optional(),
  status:         z.enum(['pending', 'delivered', 'failed']).optional(),
  delivered_at:   z.string().datetime().optional().nullable(),
  notes:          z.string().optional(),
  longitude:      z.number().optional().nullable(),
  latitude:       z.number().optional().nullable(),
})

export const updateDestinationStatusSchema = z.object({
  status:       z.enum(['pending', 'delivered', 'failed']),
  delivered_at: z.string().datetime().optional(),
})


// A drop-off pinned this close to the pickup is the pickup picked twice. Kept in
// step with SAME_LOCATION_METERS in the web wizard's bookingValidation.ts, which
// stops it before submit; closer-but-not-same drop-offs are only confirmed there.
const SAME_LOCATION_METERS = 20

const normalizeAddress = (a: string) => a.trim().toLowerCase().replace(/\s+/g, ' ')

function metersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h))
}

type RouteShape = {
  origin: string
  origin_latitude?: number
  origin_longitude?: number
  destinations: { address: string; latitude?: number; longitude?: number }[]
}

function refuseDropoffAtPickup(b: RouteShape, ctx: z.RefinementCtx): void {
  b.destinations.forEach((d, i) => {
    const sameText = normalizeAddress(d.address) === normalizeAddress(b.origin)
    const samePin  = b.origin_latitude != null && b.origin_longitude != null
      && d.latitude != null && d.longitude != null
      && metersBetween(b.origin_latitude, b.origin_longitude, d.latitude, d.longitude) < SAME_LOCATION_METERS
    if (sameText || samePin) {
      ctx.addIssue({
        code:    z.ZodIssueCode.custom,
        message: `Drop-off ${i + 1} cannot be the same as the pickup location`,
      })
    }
  })
}

const bookingBodySchema = z.object({
  // Optional because it is ignored for the only role that can call this route:
  // a client's booking is attributed to the company on their session, never to
  // whatever the body claims. Still uuid-checked so garbage is refused outright.
  client_id:             z.string().uuid().optional(),
  // One booking attempt, minted by the client and reused across its retries. A
  // repeat of the same attempt returns the booking that was already created
  // instead of a second copy of the same trip.
  idempotency_key:       z.string().uuid().optional(),
  origin:                z.string().min(1, 'Origin is required'),
  origin_longitude:      z.number().optional(),
  origin_latitude:       z.number().optional(),
  // No longer sent by the client wizard: the vehicle is chosen by operations at
  // assignment, which writes the assigned vehicle's model name here.
  truck_type_needed:     z.string().min(1).optional(),
  schedule_date:         z.string().date(),
  call_time:             z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'call_time must be in HH:MM format'),
  required_volume_cbm:   z.number().min(0).optional(),
  required_weight_kg:    z.number().min(0).optional(),
  required_length_cm:    z.number().min(0).optional(),
  required_net_weight_kg: z.number().min(0).optional(),
  stackable_required:    z.boolean().optional(),
  // Whether anything in the load must NOT be stacked — the constraint that
  // actually limits how a truck is loaded.
  non_stackable_cargo:   z.boolean().optional(),
  transaction_documents: z.array(z.string().url()).min(1, 'At least one transaction document is required').max(3),
  // One to three drop-offs per booking: a single trip carries at most three, and
  // the driver app's stop flow (pickup -> drop-offs -> done) is built to that.
  // The client wizard already caps its UI at 3; this is the API-side rule.
  destinations: z.array(createDestinationSchema)
    .min(1, 'At least one destination is required')
    .max(MAX_DESTINATIONS_PER_BOOKING, `A booking can have at most ${MAX_DESTINATIONS_PER_BOOKING} drop-offs`)
    .refine(
      (destinations) => {
        const orders = destinations.map((d) => d.sequence_order)
        return new Set(orders).size === orders.length
      },
      { message: 'sequence_order must be unique per destination' }
    ),
  cargo_items: z.array(createCargoItemSchema).optional(),
})

export const createBookingSchema = bookingBodySchema.superRefine(refuseDropoffAtPickup)

// A rejected booking resubmitted by its client: the same full statement as a
// new booking, minus the fields that only make sense on a first creation (the
// company comes from the session, and the booking already exists, so there is
// no attempt to de-duplicate).
export const resubmitBookingSchema = bookingBodySchema
  .omit({ client_id: true, idempotency_key: true })
  .superRefine(refuseDropoffAtPickup)

export const updateBookingSchema = z.object({
  origin:                z.string().min(1).optional(),
  origin_longitude:      z.number().optional().nullable(),
  origin_latitude:       z.number().optional().nullable(),
  truck_type_needed:     z.string().min(1).optional(),
  schedule_date:         z.string().date().optional(),
  call_time:             z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'call_time must be in HH:MM format').optional(),
  required_volume_cbm:   z.number().min(0).optional().nullable(),
  required_weight_kg:    z.number().min(0).optional().nullable(),
  required_length_cm:    z.number().min(0).optional().nullable(),
  stackable_required:    z.boolean().optional().nullable(),
  transaction_documents: z.array(z.string().url()).min(1).max(3).optional().nullable(),
})

// Stop confirmations from the driver app carry the proof photo the driver took
// at that stop (already uploaded via POST /driver/proof-photo).
export const driverStopProofSchema = z.object({
  proof_photo_url: z.string().url('A proof photo is required to confirm this stop'),
  // Set by the app when the driver has deliberately chosen to run a booking
  // ahead of its scheduled day. Only the pickup consults it; it is recorded in
  // the audit log so an early start is never silent.
  early_start: z.boolean().optional(),

  // Where the driver was when they confirmed, captured on the device at that
  // moment. It has to travel in the body rather than being read server-side:
  // confirmations queue offline and may arrive hours later, from somewhere else
  // entirely, so a position measured on arrival is the only one that means
  // anything. Optional so a phone with no fix can still reach the gate and be
  // told what is wrong, instead of failing validation with nothing to show.
  latitude:   z.number().min(-90).max(90).optional(),
  longitude:  z.number().min(-180).max(180).optional(),
  accuracy_m: z.number().nonnegative().optional(),

  // Accepted only so an older app's queued confirmation isn't refused as
  // malformed; IGNORED since 2026-11-14 (drivers can't confirm from outside the
  // radius any more). The stop is judged on its position alone.
  override_reason: z.string().trim().min(3).max(300).optional(),

  // When the driver did it (phone clock, corrected by X-Device-Time). A
  // confirmation that sat in the offline queue through a driver swap is judged
  // by this time, not by when it arrived (late-confirmation.service).
  confirmed_at: z.string().max(40).optional(),
})

// A single position ping from the driver app while a booking is in transit.
//
// Unlike a stop confirmation this is disposable: the app sends these constantly,
// never queues them, and drops any that fail. So the position is required here
// (a ping with no coordinates is nothing) while `recorded_at` carries the
// device's own timestamp — the service refuses fixes that are too old to be
// worth drawing, and it can only know that if the device says when it looked.
export const driverLocationPingSchema = z.object({
  latitude:    z.number().min(-90).max(90),
  longitude:   z.number().min(-180).max(180),
  accuracy_m:  z.number().nonnegative().max(10_000).optional().nullable(),
  // Metres per second, straight off the platform's location object. Negative is
  // how both iOS and Android report "unknown", so it is normalised away rather
  // than rejected — a ping is still useful without it.
  speed_mps:   z.number().min(-1).max(90).optional().nullable(),
  heading_deg: z.number().min(-1).max(360).optional().nullable(),
  recorded_at: z.string().datetime({ offset: true }),
  // Sent by the app (2026-11-06+) on the first ping after a silence: why the
  // fixes in between never went out. Diagnostic only; older apps omit it.
  gap: z.object({
    since_ms:     z.number().int().nonnegative().max(7 * 24 * 3600_000),
    fixes:        z.number().int().nonnegative().max(1_000_000),
    offline:      z.number().int().nonnegative().max(1_000_000),
    failed:       z.number().int().nonnegative().max(1_000_000),
    last_error:   z.string().max(200).nullable().optional(),
    background:   z.boolean().optional(),
    restarted:    z.boolean().optional(),
  }).optional(),
})

export const updateBookingStatusSchema = z.object({
  status: z.enum(['pending', 'approved', 'assigned', 'in_transit', 'completed', 'cancelled']),
  // The administrator's remarks when rejecting a booking outright. Optional —
  // this endpoint also drives ordinary lifecycle moves that carry no remarks.
  rejection_reason: z.string().min(1).max(500).optional(),
  // What is wrong, when this rejects a pending booking (required by the service then).
  rejection_fields: rejectionFieldsSchema.optional(),
  // The administrator's remarks when approving. Required by the service only
  // when this call actually approves a pending booking.
  approval_remarks: z.string().trim().min(1).max(500).optional(),
  // The booking's review_version as the caller's screen showed it; required by
  // the service to approve or reject a pending booking (409 when it moved).
  expected_version: z.number().int().min(1).optional(),
})


// The general manager's decision — the single approval gate on a booking. A
// rejection must carry the GM's remarks; the client sees them in the rejection
// notification and on the booking record.
/** The client's account of what went wrong, sent instead of confirming. */
export const reportDeliveryIssueSchema = z.object({
  note: z.string().trim().min(5, 'Describe the problem in a few words').max(1000),
})

// The client cancels a booking still waiting for approval: an optional reason
// from the pick-list and an optional note (user 2026-12-07).
export const cancelPendingBookingSchema = z.object({
  reason: z.enum(CLIENT_CANCEL_REASONS).nullable().optional(),
  note:   z.string().trim().max(CLIENT_CANCEL_NOTE_MAX, `Keep the note under ${CLIENT_CANCEL_NOTE_MAX} characters`).nullable().optional(),
})

export const gmReviewSchema = z.object({
  gm_status:        z.enum(['approved', 'rejected']),
  rejection_reason: z.string().min(1).optional(),
  rejection_fields: rejectionFieldsSchema.optional(),
  approval_remarks: z.string().trim().min(1).max(500).optional(),
  // The booking's review_version as the General Manager's screen showed it
  // (required by the service; a screen without it is told to reload).
  expected_version: z.number().int().min(1).optional(),
}).refine(
  (data) => data.gm_status !== 'rejected' || !!data.rejection_reason?.trim(),
  { message: 'Remarks explaining the rejection are required', path: ['rejection_reason'] }
).refine(
  (data) => data.gm_status !== 'rejected' || (data.rejection_fields?.length ?? 0) > 0,
  { message: 'Mark at least one detail the client has to correct', path: ['rejection_fields'] }
).refine(
  (data) => data.gm_status !== 'approved' || !!data.approval_remarks?.trim(),
  { message: 'Remarks are required to approve a booking', path: ['approval_remarks'] }
)

// The driver's plan for one calendar month, sent whole rather than as a diff:
// the calendar screen holds the month, so a save is "these are my days". The
// service ignores days that have already passed.
export const driverAvailabilityDaysSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM'),
  days:  z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'days must be YYYY-MM-DD')).max(31),
})