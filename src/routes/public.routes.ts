import { Router, Request, Response } from 'express'
import { globalLimiter, contactFormLimiter, publicAssistantLimiter, publicAssistantIpLimiter } from '../middlewares/rateLimit.middleware.js'
import { z } from 'zod'
import { askAssistant } from '../services/support/assistant.service.js'
import { validate } from '../middlewares/validate.middleware.js'
import { requireCaptcha } from '../middlewares/captcha.middleware.js'
import { getPublicMetrics } from '../services/public/metrics.service.js'
import { logSystem } from '../lib/log-system.js'
import { sendContactInquiryEmail } from '../lib/mailer.js'
import { contactInquirySchema, type ContactInquiryInput } from '../schema/public/contact.schema.js'

/**
 * Unauthenticated, read-only endpoints for the marketing site.
 *
 *   GET  /api/public/metrics   aggregate delivery figures for the landing page
 *   POST /api/public/contact   the landing page's contact form, emailed to the company inbox
 *
 * Aggregates only — nothing here may ever return a record, a name or an id.
 * The contact form only sends; it stores nothing and returns nothing back.
 */

const router = Router()

router.get('/metrics', globalLimiter, async (_req: Request, res: Response) => {
  try {
    const data = await getPublicMetrics()
    res.set('Cache-Control', 'public, max-age=300')
    res.status(200).json({ status: 'success', data })
  } catch (err) {
    logSystem({
      log_level:  'error',
      event_type: 'server_error',
      source:     'public.metrics',
      message:    (err as Error)?.message ?? 'Failed to compute public metrics',
    })
    res.status(500).json({ status: 'error', message: 'Metrics are unavailable right now.' })
  }
})

router.post('/contact', contactFormLimiter, requireCaptcha('contact'), validate(contactInquirySchema), async (req: Request, res: Response) => {
  const body = req.body as ContactInquiryInput

  // A filled honeypot is a bot. Answer exactly as for a real message so it
  // learns nothing, but send nothing.
  if (body.website && body.website.trim() !== '') {
    res.status(200).json({ status: 'success', message: 'Message sent.' })
    return
  }

  try {
    await sendContactInquiryEmail({
      firstName: body.first_name,
      lastName:  body.last_name,
      email:     body.email,
      phone:     body.phone ?? null,
      message:   body.message,
    })
    res.status(200).json({ status: 'success', message: 'Message sent.' })
  } catch {
    // The mailer already wrote the system log with the provider's reason.
    res.status(502).json({
      status:  'error',
      message: 'We could not send your message right now. Please try again, or email or call us directly.',
    })
  }
})

/**
 * The landing page help assistant's AI answer (Gemini, grounded in the public
 * knowledge: no account-only passages). Asked only when the page's keyword
 * matcher has no confident answer. Per-browser limit (visitor_id) + a looser
 * per-address one + Turnstile + a daily cap for all visitors (assistant.service). A model problem is never an error
 * status: 'unavailable' tells the page to use its keyword answers.
 */
const publicAssistantSchema = z.object({
  question: z.string().trim().min(1).max(300),
  earlier:  z.array(z.string().max(300)).max(3).optional(),
  // Only read by publicAssistantLimiter (a random id the page keeps per browser).
  visitor_id: z.string().max(64).optional(),
}).strict()

router.post('/assistant', publicAssistantIpLimiter, publicAssistantLimiter, requireCaptcha('assistant'), validate(publicAssistantSchema),
  async (req: Request, res: Response) => {
    try {
      const data = await askAssistant(req.body.question, req.body.earlier ?? [], 'public')
      res.status(200).json({ status: 'success', data })
    } catch {
      res.status(200).json({ status: 'success', data: { status: 'unavailable' } })
    }
  })

export default router
