/**
 * The parts of a booking an approver can mark as wrong when rejecting it
 * (user 2026-12-07). The client's resubmission is a NEW booking copied from the
 * rejected one; only the marked parts can differ, everything else is copied
 * from the rejected booking by the server.
 *
 * Pattern: Stripe Connect `requirements.errors` and Grab / Uber driver
 * onboarding name exactly what failed, and only that is asked for again.
 * Web mirror: logistics-frontend lib/booking-rejection-fields.ts (same ids and
 * labels). The database CHECK on bookings.rejection_fields lists the same ids.
 */
export const REJECTION_FIELDS = [
  'pickup_date',
  'pickup_time',
  'pickup_location',
  'dropoffs',
  'cargo',
  'documents',
] as const

export type RejectionField = (typeof REJECTION_FIELDS)[number]

export const REJECTION_FIELD_LABELS: Record<RejectionField, string> = {
  pickup_date:     'Pickup date',
  pickup_time:     'Pickup time',
  pickup_location: 'Pickup location',
  dropoffs:        'Drop-off locations',
  cargo:           'Cargo',
  documents:       'Documents',
}

/** "Pickup date, Cargo and Documents" in the order of REJECTION_FIELDS. */
export function rejectionFieldList(fields: readonly string[] | null | undefined): string {
  const names = REJECTION_FIELDS.filter((f) => fields?.includes(f)).map((f) => REJECTION_FIELD_LABELS[f])
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** Known ids only, in canonical order, without repeats. */
export function normalizeRejectionFields(fields: readonly string[] | null | undefined): RejectionField[] {
  return REJECTION_FIELDS.filter((f) => fields?.includes(f))
}
