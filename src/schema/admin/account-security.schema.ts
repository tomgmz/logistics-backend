import { z } from 'zod'

/**
 * How the IT Administrator confirmed it is really the person before handing a
 * temporary password over (help-desk verification; CISA/FBI warn of callers
 * posing as staff). It goes on the audit record.
 *   callback   called them back on the phone number already on their account
 *   in_person  saw them in person with an ID
 */
export const IDENTITY_VERIFICATIONS = ['callback', 'in_person'] as const
export type IdentityVerification = typeof IDENTITY_VERIFICATIONS[number]

const verificationField = z.enum(IDENTITY_VERIFICATIONS, {
  message: 'Say how you confirmed it is really them.',
})

export const resetPasswordSchema = z.object({
  verification: verificationField,
})

/**
 * Deactivate (every role): the IT Administrator says why. It goes on the audit
 * record, so later it is clear whether an account was switched off for leaving,
 * leave, or because something is being looked into. `notify` emails the
 * person (unticked for an investigation, so they are not warned).
 */
export const deactivateSchema = z.object({
  reason: z
    .string({ message: 'Say why you are deactivating this account.' })
    .trim()
    .min(10, 'Give a reason of at least 10 characters. It goes on the audit record.')
    .max(500, 'Reason is too long'),
  /** Email them that the account was deactivated (never the reason). Left out = no email. */
  notify: z.boolean().optional(),
})
