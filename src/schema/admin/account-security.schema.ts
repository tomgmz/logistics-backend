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

/** Lift the lock; with reset_password a temporary password is issued too, so a verification is needed. */
export const liftInvestigationLockSchema = z.object({
  reset_password: z.boolean().default(false),
  verification:   verificationField.optional(),
}).refine((v) => !v.reset_password || !!v.verification, {
  message: 'Say how you confirmed it is really them.',
  path:    ['verification'],
})

/** Lock for investigation: the reason goes on the account and the audit record. */
export const investigationLockSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Give a reason of at least 10 characters. It goes on the audit record.')
    .max(500, 'Reason is too long'),
})
