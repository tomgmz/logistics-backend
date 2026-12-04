import { Request, Response } from 'express'
import { getRequestMeta, param } from '../../lib/controller-utils.js'
import * as AccountSecurityService from '../../services/admin/account-security.service.js'
import { AccountSecurityError } from '../../services/admin/account-security.service.js'

/** 404 for a missing account, 409 for a rule refusal, 500 for anything else. */
function fail(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  const status = err instanceof AccountSecurityError
    ? (err.code === 'NOT_FOUND' ? 404 : 409)
    : 500
  res.status(status).json({
    status: 'error',
    message,
    ...(err instanceof AccountSecurityError ? { code: err.code } : {}),
  })
}

/** A password is in the body: no browser, proxy or service worker keeps it. */
function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store')
  res.set('Pragma', 'no-cache')
}

/** POST /admin/users/:id/reset-password — returns the temporary password once. */
export async function resetPassword(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await AccountSecurityService.resetPasswordByItAdmin(param(req.params.id), userId!, req.body.verification)
    noStore(res)
    res.status(200).json({ status: 'success', data })
  } catch (err) {
    fail(res, err)
  }
}

/** POST /admin/users/:id/activate-with-reset { verification } — activates and returns a temporary password once. */
export async function activateWithReset(req: Request, res: Response) {
  try {
    const { userId } = getRequestMeta(req)
    const data = await AccountSecurityService.activateWithPasswordReset(param(req.params.id), userId!, req.body.verification)
    noStore(res)
    res.status(200).json({ status: 'success', data })
  } catch (err) {
    fail(res, err)
  }
}
