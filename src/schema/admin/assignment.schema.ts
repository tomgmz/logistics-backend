import { z } from 'zod'
import { PLATE_REGEX, PLATE_ERROR } from './truck.schema.js'

// A booking can be crewed two ways:
//  - company path: pick a registered driver + truck (driver_id + truck_id)
//  - vendor path:  pick a registered VENDOR driver (vendor_driver_user_id) and
//    type the vendor's vehicle. The server copies the driver's details and their
//    vendor onto the delivery snapshot; no fleet record is referenced for the
//    vehicle, because vendor vehicles are never registered.
export const assignBookingSchema = z.object({
  driver_id: z.string().uuid('driver_id must be a valid UUID').optional(),
  truck_id:  z.string().uuid('truck_id must be a valid UUID').optional(),

  is_vendor_supplied:    z.boolean().optional().default(false),
  vendor_driver_user_id: z.string().uuid('Choose a vendor driver').optional(),
  // Same rule as a fleet vehicle's plate (truck.schema.ts).
  vendor_vehicle_plate:  z.string().trim().toUpperCase().regex(PLATE_REGEX, PLATE_ERROR).optional(),
  vendor_vehicle_type:   z.string().trim().min(1, 'Choose the vehicle type').max(60).optional(),

  // Optional second driver, from the same kind of pool as the main one. null
  // (or absent) means none; sending null on a re-assign removes them.
  second_driver_id:             z.string().uuid('second_driver_id must be a valid UUID').nullable().optional(),
  second_vendor_driver_user_id: z.string().uuid('Choose a valid second vendor driver').nullable().optional(),

  // Optional helper on a route of 30 km or less, by name only — information,
  // not a crew member. The distance rule itself is applied by the service.
  helper_name: z.string().trim().max(120, 'Helper name is too long').nullable().optional(),

  // Why an assigned crew is being changed (2026-11-21, like Bringg's reassign
  // reason). Required by the service only when the booking already had a crew
  // and this call changes the driver, second driver, helper or vehicle; the
  // first assignment needs none. Kept in booking_crew_changes.
  change_reason: z.string().trim().max(500, 'Keep the reason under 500 characters').nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.is_vendor_supplied) {
    if (!data.vendor_driver_user_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_driver_user_id'],
        message: 'Choose the vendor driver for a vendor-supplied assignment' })
    }
    if (!data.vendor_vehicle_plate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_vehicle_plate'],
        message: 'Vehicle plate is required for a vendor-supplied assignment' })
    }
    if (!data.vendor_vehicle_type) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_vehicle_type'],
        message: 'Vehicle type is required for a vendor-supplied assignment' })
    }
    if (data.second_driver_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['second_driver_id'],
        message: 'A vendor-supplied delivery takes a vendor driver as the second driver' })
    }
    if (data.second_vendor_driver_user_id && data.second_vendor_driver_user_id === data.vendor_driver_user_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['second_vendor_driver_user_id'],
        message: 'The second driver must be a different person from the main driver' })
    }
  } else {
    if (data.second_vendor_driver_user_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['second_vendor_driver_user_id'],
        message: 'A company delivery takes a company driver as the second driver' })
    }
    if (data.second_driver_id && data.second_driver_id === data.driver_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['second_driver_id'],
        message: 'The second driver must be a different person from the main driver' })
    }
    if (data.vendor_driver_user_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_driver_user_id'],
        message: 'A vendor driver only applies to a vendor-supplied assignment' })
    }
    if (!data.driver_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['driver_id'],
        message: 'driver_id is required' })
    }
    if (!data.truck_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['truck_id'],
        message: 'truck_id is required' })
    }
  }
})

export const updateDeliveryStatusSchema = z.object({
  status: z.enum(['pending', 'in_transit', 'delivered', 'failed']),
  pickup_time:   z.string().datetime().optional(),
  delivery_time: z.string().datetime().optional(),
})

// The office completing a step for the driver (phone stolen or dead).
export const officeStepSchema = z.object({
  reason: z.string().trim().min(5, 'Say why the office is confirming this (at least 5 characters)').max(300),
})

// The office recording an incident on the road; the drop-offs named (or every
// open one) are marked failed.
export const officeIncidentSchema = z.object({
  incident_type: z.enum(['truck_stolen', 'goods_stolen', 'accident', 'goods_damaged', 'client_refused', 'other']),
  note:          z.string().trim().min(5, 'Describe what happened (at least 5 characters)').max(500),
  trip_stop_ids: z.array(z.string().uuid()).max(50).optional().nullable(),
})

// Replacing the crew of a delivery already on the road (paused): the full new
// crew, with the current members re-sent where they stay. From the 8338 fleet
// (driver_id + truck_id) or from a vendor (vendor driver + typed vehicle).
export const replaceCrewSchema = z.object({
  driver_id:        z.string().uuid('driver_id must be a valid UUID').optional(),
  truck_id:         z.string().uuid('truck_id must be a valid UUID').optional(),
  second_driver_id: z.string().uuid('second_driver_id must be a valid UUID').nullable().optional(),
  helper_name:      z.string().trim().max(120, 'Helper name is too long').nullable().optional(),
  reason_note:      z.string().trim().min(3, 'Say why the driver or vehicle is being replaced').max(500),
  is_vendor_supplied:           z.boolean().optional().default(false),
  vendor_driver_user_id:        z.string().uuid('Choose a vendor driver').optional(),
  second_vendor_driver_user_id: z.string().uuid('Choose a valid second vendor driver').nullable().optional(),
  vendor_vehicle_plate:         z.string().trim().toUpperCase().regex(PLATE_REGEX, PLATE_ERROR).optional(),
  vendor_vehicle_type:          z.string().trim().max(60).nullable().optional(),
}).strict().superRefine((data, ctx) => {
  if (data.is_vendor_supplied) {
    if (!data.vendor_driver_user_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_driver_user_id'], message: 'Choose the vendor driver' })
    }
    if (!data.vendor_vehicle_plate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_vehicle_plate'], message: 'Vehicle plate is required for a vendor vehicle' })
    }
    if (!data.vendor_vehicle_type) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vendor_vehicle_type'], message: 'Vehicle type is required for a vendor vehicle' })
    }
  } else {
    if (!data.driver_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['driver_id'], message: 'driver_id is required' })
    if (!data.truck_id)  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['truck_id'],  message: 'truck_id is required' })
  }
})

export type AssignBookingInput       = z.infer<typeof assignBookingSchema>
export type UpdateDeliveryStatusInput = z.infer<typeof updateDeliveryStatusSchema>
/** The office accepting a late drop-off confirmation (optional note). */
export const lateAcceptSchema = z.object({
  note: z.string().trim().max(300).optional().nullable(),
})

/** The office dismissing one: a reason is required. */
export const lateDismissSchema = z.object({
  reason: z.string().trim().min(3, 'Say why this late confirmation is being dismissed').max(300),
})
