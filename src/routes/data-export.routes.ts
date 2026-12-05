import { Router, type Request, type Response } from 'express'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { keyOf, openFile } from '../lib/storage.js'
import { logSystem, logSystemError } from '../lib/log-system.js'
import { dataExportLimiter } from '../middlewares/rateLimit.middleware.js'
import { findExportByToken, markDownloaded } from '../services/admin/client-data-export.service.js'

/**
 * The client data export link (services/admin/client-data-export.service.ts).
 * Emailed when sign-in closes after the contract ends, so no session is
 * possible: the 256-bit token in the address is the permission, as with a
 * password reset link. Only its SHA-256 is stored. The web page
 * /data-export?token=… reads the summary, then sends the browser to /download.
 *
 *   GET /api/data-export/:token           → { company_name, contract_valid_until, bytes, expires_at }
 *   GET /api/data-export/:token/download  → the zip
 *
 * 404 for a token we never issued, 410 once the link has expired (30 days, or
 * a newer link was sent).
 */
const router = Router()

function refuse(res: Response, state: 'unknown' | 'expired') {
  res.setHeader('Cache-Control', 'no-store')
  if (state === 'expired') {
    return res.status(410).json({
      status: 'error', code: 'DATA_EXPORT_EXPIRED',
      message: 'This download link has expired. Contact 8338 Logistics and we will send you a new one.',
    })
  }
  return res.status(404).json({
    status: 'error', code: 'DATA_EXPORT_NOT_FOUND',
    message: 'This download link is not valid. Check that the whole link from the email was opened, or contact 8338 Logistics.',
  })
}

router.get('/:token', dataExportLimiter, async (req: Request, res: Response) => {
  try {
    const found = await findExportByToken(String(req.params.token ?? ''))
    if (found.state !== 'ok') return refuse(res, found.state)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.json({
      status: 'success',
      data: {
        company_name:         found.company_name,
        contract_valid_until: found.contract_valid_until,
        bytes:                found.bytes,
        expires_at:           found.expires_at,
      },
    })
  } catch (err) {
    logSystemError('data-export.routes', 'server_error', err)
    res.status(500).json({ status: 'error', message: 'Could not open the download. Please try again.' })
  }
})

router.get('/:token/download', dataExportLimiter, async (req: Request, res: Response) => {
  let found: Awaited<ReturnType<typeof findExportByToken>>
  try {
    found = await findExportByToken(String(req.params.token ?? ''))
  } catch (err) {
    logSystemError('data-export.routes', 'server_error', err)
    return res.status(500).json({ status: 'error', message: 'Could not open the download. Please try again.' })
  }
  if (found.state !== 'ok') return refuse(res, found.state)

  let obj: Awaited<ReturnType<typeof openFile>>
  try {
    obj = await openFile(keyOf(found.file_ref))
  } catch (err) {
    logSystemError('storage.read', 'external_api', err, { path: '/api/data-export', export_id: found.export_id })
    return res.status(502).json({ status: 'error', message: 'The download could not be loaded. Please try again in a few minutes.' })
  }

  const fileName = keyOf(found.file_ref).split('/').pop() || 'data-export.zip'
  const ascii    = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_')
  res.status(200)
  res.setHeader('Content-Type', 'application/zip')
  if (obj.ContentLength != null) res.setHeader('Content-Length', String(obj.ContentLength))
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')

  if (!obj.Body) return res.end()
  try {
    await pipeline(obj.Body as Readable, res)
    await markDownloaded(found.export_id)
    // Nobody signed in did this, so it is a system record (CLAUDE.md), not an audit one.
    logSystem({
      log_level: 'info', event_type: 'email_event', source: 'client-data-export',
      message:   `Data export downloaded for ${found.company_name ?? 'a client'}.`,
      metadata:  { export_id: found.export_id },
    })
  } catch {
    // The browser dropped the connection (cancelled, or the network went); they can start it again.
    if (!res.headersSent) res.status(502).end()
  }
})

export default router
