import { z } from 'zod'
import { coreCreateFields, coreUpdateFields } from './shared.schema.js'

export const updateITAdminSchema = z.object({
  ...coreUpdateFields(),
})

/**
 * The successor's details. `created_by` is dropped from the core fields on
 * purpose: the actor is the outgoing IT Admin from the session, never the body.
 */
export const itAdminSuccessorSchema = z.object({
  ...(() => {
    const { created_by: _ignored, ...rest } = coreCreateFields()
    return rest
  })(),
  // The email is an archived IT Administrator's: bring that same account back
  // instead of creating a second one (2026-12-06). Must be asked for explicitly.
  reuse_archived: z.boolean().optional(),
})

/** Continue on the replacement form: are the email and mobile free (2026-12-06)? */
export const checkSuccessorSchema = z.object({
  email: z.string().trim().max(254),
  phone: z.string().trim().max(32).optional(),
})

/** Starting a handover: why (kept on the audit record), and the successor if already known. */
export const startHandoverSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Give a reason of at least 10 characters — this goes on the audit record')
    .max(500, 'Reason is too long'),
  successor: itAdminSuccessorSchema.nullable().optional(),
  // No stand-in to choose since 2026-11-27: the General Manager takes over on
  // day 30 (it-admin.service findActiveGm). An old client still sending one is ignored.
})

/** The General Manager revokes the IT Administrator at once (2026-12-01). The password is checked and removed by requirePassword before this runs. */
export const revokeItAdminSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Give a reason of at least 10 characters — this goes on the audit record')
    .max(500, 'Reason is too long'),
})

/** The General Manager asks to take over an IT Administrator who can't be reached (2026-11-27). */
export const startTakeoverSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(10, 'Give a reason of at least 10 characters — this goes on the audit record')
    .max(500, 'Reason is too long'),
})
