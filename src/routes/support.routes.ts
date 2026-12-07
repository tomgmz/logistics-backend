import { Router, Request, Response } from 'express'
import { z } from 'zod'
import { authenticate, authorize } from '../middlewares/auth.middleware.js'
import { assistantLimiter } from '../middlewares/rateLimit.middleware.js'
import { validate } from '../middlewares/validate.middleware.js'
import { askAssistant } from '../services/support/assistant.service.js'

/**
 * The signed-in client's help assistant.
 *
 *   POST  /support/assistant   an AI answer grounded in the FAQ and business
 *                              knowledge (Gemini)
 *
 * Conversations with our team live in support-chat.routes.ts (also under
 * /support). Support tickets were removed on 2026-12-07 (user): conversations
 * are the only support channel, and a resolved one is a final transcript.
 */

const router = Router()

const isClient = authorize('client')

const assistantSchema = z.object({
  question: z.string().trim().min(1).max(300),
  /** Up to three earlier questions from the same chat, for follow-ups. */
  earlier:  z.array(z.string().max(300)).max(3).optional(),
}).strict()

// Never an error status for a model problem: 'unavailable' tells the web to
// fall back to its keyword answers.
router.post('/assistant', authenticate, assistantLimiter, isClient, validate(assistantSchema),
  async (req: Request, res: Response) => {
    try {
      const data = await askAssistant(req.body.question, req.body.earlier ?? [])
      res.status(200).json({ status: 'success', data })
    } catch {
      res.status(200).json({ status: 'success', data: { status: 'unavailable' } })
    }
  })

export default router
