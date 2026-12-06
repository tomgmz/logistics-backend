import { HttpError } from '../../lib/http-error.js'
import { PHONE_TAKEN_MESSAGE } from '../../lib/phone-unique.js'
import { Request, Response } from 'express'
import { getRequestMeta, param } from '../../lib/controller-utils.js'
import * as ITAdminService from '../../services/admin/it-admin.service.js'

export async function getAllITAdmins(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ITAdminService.getAllITAdmins(userId)
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

export async function getITAdminById(req: Request, res: Response) {
  try {
    const data = await ITAdminService.getITAdminById(param(req.params.id))
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    const status = err.message === 'IT Administrator not found' ? 404 : 500
    res.status(status).json({ status: 'error', message: err.message })
  }
}

// Codes the service raises for rule violations rather than failures — each is a
// deliberate refusal the caller can act on, not a server problem.
const CONFLICT_CODES = new Set([
  'IT_ADMIN_EXISTS',
  'LAST_IT_ADMIN',
  'IT_ADMIN_SELF_ACTION',
  'NO_ACTIVE_IT_ADMIN',
  'MULTIPLE_ACTIVE_IT_ADMINS',
])

/**
 * 409 for a rule violation, 500 for anything else.
 *
 * `users_one_active_it_admin` is included because the service pre-check can lose
 * a race with a concurrent create — the index is the real guarantee, and a caller
 * who hits it deserves the same answer as one who hit the pre-check.
 */
function statusForError(err: any): number {
  if (CONFLICT_CODES.has(err?.code)) return 409
  if (typeof err?.message === 'string' && err.message.includes('users_one_active_it_admin')) return 409
  return 500
}

/** The caller's place in a handover: seat holder, or rendering until a date. */
export async function getHandoverStatus(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ITAdminService.getHandoverStatus(userId!)
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

// Refusals a handover step can raise; each is the caller's to fix, not a server fault.
const HANDOVER_CONFLICTS = new Set([
  'NOT_SEAT_HOLDER', 'HANDOVER_OPEN', 'NO_OPEN_HANDOVER', 'SUCCESSOR_PENDING',
  'NO_SUCCESSOR', 'SUCCESSOR_CONFIRMED', 'BAD_STANDIN', 'STANDIN_ACTIVE',
  // Emergency takeover by the General Manager (2026-11-27).
  'NOT_GM', 'SEAT_EMPTY', 'SEAT_TAKEN', 'SEAT_CHANGED', 'TAKEOVER_WAITING', 'NOT_OUTGOING',
  // Immediate revocation (2026-12-01).
  'NOT_REVOKED',
  // Finish Handover by the previous IT Administrator (2026-12-06).
  'NOT_RENDERING',
  // The replacement's email is already used, or is an archived IT Administrator's (2026-12-06).
  'EMAIL_TAKEN', 'ARCHIVED_IT_ADMIN', 'NOT_ARCHIVED',
])

/** Refusals about one form field, so the web shows them under that field. */
const FIELD_FOR_CODE: Record<string, string> = { EMAIL_TAKEN: 'email', ARCHIVED_IT_ADMIN: 'email' }

/** One handler shape for every handover step. The actor is always the caller. */
function handoverStep(
  run: (req: Request, actorId: string) => Promise<unknown>,
  message: string,
  created = false,
) {
  return async (req: Request, res: Response) => {
    try {
      const { userId } = getRequestMeta(req)
      const data = await run(req, userId!)
      res.status(created ? 201 : 200).json({ status: 'success', message, data: data ?? null })
    } catch (err: any) {
      console.error('IT ADMIN HANDOVER ERROR:', err)
      // An HttpError (e.g. the mobile number already used) carries its own status.
      const status = HANDOVER_CONFLICTS.has(err?.code) ? 409
        : err instanceof HttpError ? err.status
        : statusForError(err)
      const field = FIELD_FOR_CODE[err?.code] ?? (err?.message === PHONE_TAKEN_MESSAGE ? 'phone' : undefined)
      res.status(status).json({ status: 'error', code: err.code, message: err.message, ...(field && { field }) })
    }
  }
}

export const startHandover = handoverStep(
  (req, actor) => ITAdminService.startHandover(req.body, actor),
  `Handover started. You stay the IT Administrator until your replacement sets their password.`,
  true,
)
export const addSuccessor = handoverStep(
  (req, actor) => ITAdminService.addSuccessor(req.body, actor),
  'Replacement added. They were emailed a temporary password.',
  true,
)
export const resendSuccessor = handoverStep(
  (_req, actor) => ITAdminService.resendSuccessorSignIn(actor),
  'A new sign-in email was sent to your replacement.',
)
export const replaceSuccessor = handoverStep(
  (_req, actor) => ITAdminService.replaceSuccessor(actor),
  'Replacement removed. You can add a different one.',
)
export const cancelHandover = handoverStep(
  (_req, actor) => ITAdminService.cancelHandover(actor),
  'Handover cancelled. The IT Administrator keeps the role.',
)
/** Continue on the replacement form: is the email or the mobile number already used? (2026-12-06) */
export async function checkSuccessor(req: Request, res: Response) {
  try {
    const data = await ITAdminService.checkSuccessorDetails(req.body)
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

export const finishRender = handoverStep(
  (_req, actor) => ITAdminService.finishRender(actor),
  'Handover finished. Your account is closed.',
)
export const endPredecessor = handoverStep(
  (req, actor) => ITAdminService.endPredecessorRender(String(req.params.id), actor),
  "The previous IT Administrator's access has ended.",
)
export const startTakeover = handoverStep(
  (req, actor) => ITAdminService.startEmergencyTakeover(req.body.reason, actor),
  'Takeover requested. The IT Administrator was emailed and can cancel it during the waiting period.',
  true,
)
export const revokeNow = handoverStep(
  (req, actor) => ITAdminService.revokeItAdminNow({ reason: req.body.reason }, actor),
  'IT Administrator deactivated. You now stand in as IT Administrator.',
)
export const restoreRevoked = handoverStep(
  (_req, actor) => ITAdminService.restoreRevokedItAdmin(actor),
  'IT Administrator activated. They hold the role again.',
)
export const addToEmptySeat = handoverStep(
  (req, actor) => ITAdminService.addItAdminToEmptySeat(req.body, actor),
  'IT Administrator added. They were emailed a temporary password.',
  true,
)

export async function updateITAdmin(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ITAdminService.updateITAdmin(param(req.params.id), req.body, userId)
    res.status(200).json({ status: 'success', data })
  } catch (err: any) {
    res.status(500).json({ status: 'error', message: err.message })
  }
}

export async function deleteITAdmin(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    await ITAdminService.deleteITAdmin(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'IT Administrator archived successfully' })
  } catch (err: any) {
    res.status(statusForError(err)).json({ status: 'error', code: err.code, message: err.message })
  }
}

export async function deactivateITAdmin(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ITAdminService.deactivateITAdmin(param(req.params.id), userId, req.body.reason, req.body.notify === true)
    res.status(200).json({ status: 'success', message: 'IT Administrator deactivated', data })
  } catch (err: any) {
    const status = err.message.includes('not found') ? 404
      : err.message.includes('already') ? 409
      : statusForError(err)
    res.status(status).json({ status: 'error', code: err.code, message: err.message })
  }
}

export async function activateITAdmin(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await ITAdminService.activateITAdmin(param(req.params.id), userId)
    res.status(200).json({ status: 'success', message: 'IT Administrator activated', data })
  } catch (err: any) {
    const status = err.message.includes('not found') ? 404
      : err.message.includes('already') ? 409
      : 500
    res.status(status).json({ status: 'error', message: err.message })
  }
}