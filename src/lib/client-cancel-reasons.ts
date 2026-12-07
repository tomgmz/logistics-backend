/**
 * Why a client cancelled their own booking before approval: an optional pick
 * from a short list, like Lalamove and Grab (user 2026-12-07). The DB CHECK
 * bookings_client_cancel_reason_check holds the same codes; the web mirror is
 * logistics-frontend/src/lib/client-cancel-reasons.ts.
 */
export const CLIENT_CANCEL_REASONS = [
  'plans_changed',
  'booked_by_mistake',
  'wrong_details',
  'found_another_way',
  'other',
] as const

export type ClientCancelReason = (typeof CLIENT_CANCEL_REASONS)[number]

export const CLIENT_CANCEL_REASON_LABEL: Record<ClientCancelReason, string> = {
  plans_changed:     'Plans changed',
  booked_by_mistake: 'Booked by mistake',
  wrong_details:     'Wrong details',
  found_another_way: 'Found another way to deliver',
  other:             'Other',
}

/** Most a cancel note may hold (DB CHECK bookings_client_cancel_note_check). */
export const CLIENT_CANCEL_NOTE_MAX = 500

/** "Plans changed: <note>", "<note>", "Plans changed", or null. */
export function clientCancelReasonText(reason: string | null | undefined, note: string | null | undefined): string | null {
  const label = reason && reason !== 'other' ? CLIENT_CANCEL_REASON_LABEL[reason as ClientCancelReason] ?? null : null
  const n = note?.trim() || null
  if (label && n) return `${label}: ${n}`
  return label ?? n
}
