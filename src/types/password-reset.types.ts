// Admin-mediated password reset requests.
//
// A user cannot reset their own password unattended: they raise a request, it
// lands in one admin queue, and that admin sends the one-time link. Which queue
// is decided once at request time and frozen on the row — see handlerGroupFor().

export type ResetHandlerGroup = 'company_admin' | 'it_admin'

// How the request reaches the user.
//   'link' — an admin sends a one-time link from their queue. Everyone but the
//            IT Admin resets this way.
//   'otp'  — the IT Admin proves control of their mailbox with a 6-digit code and
//            serves themselves, because their own queue is the one they staff.
// Frozen on the row at request time, like handler_group, so the send path and the
// queue listing cannot disagree about which kind of request they are looking at.
export type ResetDeliveryMethod = 'link' | 'otp'

export type ResetRequestStatus =
  | 'pending'    // raised by the user, waiting on an admin
  | 'sent'       // admin sent the link; token is live until token_expires_at
  | 'completed'  // user set a new password (this is what lifts the lockout)
  | 'cancelled'  // closed without a reset; close_reason says why
  | 'expired'    // the sent link ran out before it was used

// Why a 'cancelled' request was closed (2026-12-01). Only 'rejected' and
// 'dismissed' are a person's decision (the IT Administrator); the rest are the
// system tidying up. Null on rows closed before the column existed.
export type ResetCloseReason =
  | 'rejected'          // IT Administrator rejected a waiting request
  | 'dismissed'         // IT Administrator removed a request whose link expired
  | 'replaced'          // a newer request from the same person took its place
  | 'signed_in'         // the person signed in, so it was no longer needed
  | 'password_changed'  // the password was changed another way
  | 'stale'             // link expired 7+ days ago and nobody acted on it
  | 'send_failed'       // the link email could not be sent

export interface PasswordResetRequestRow {
  request_id:       string
  user_id:          string
  email:            string
  requested_role:   string
  handler_group:    ResetHandlerGroup
  delivery_method:  ResetDeliveryMethod
  status:           ResetRequestStatus
  token_hash:       string | null
  token_expires_at: string | null
  sent_by:          string | null
  sent_at:          string | null
  completed_at:     string | null
  close_reason:     ResetCloseReason | null
  last_notified_at: string | null
  // OTP path only; null on every 'link' row. otp_sent_at outlives the code being
  // spent or expiring, because it is what the resend cooldown is measured from.
  otp_hash:         string | null
  otp_expires_at:   string | null
  otp_attempts:     number
  otp_sent_at:      string | null
  created_at:       string
  updated_at:       string
}

// A queue row joined with the requester's name, for the admin table.
export interface PasswordResetQueueItem extends PasswordResetRequestRow {
  first_name: string | null
  last_name:  string | null
}
