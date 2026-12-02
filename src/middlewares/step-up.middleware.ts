import { Request, Response, NextFunction } from 'express'
import { passwordMatches } from '../services/auth/auth.service.js'
import { logSystem } from '../lib/log-system.js'
import { supabase } from '../lib/supabase.js'

/**
 * Re-enter your own password before a high-risk action ("sudo mode"): GitHub,
 * Google Workspace and Microsoft Entra all ask for it again before an admin
 * action, so a stolen or unattended session alone can't do it.
 *
 * Used on every IT Administrator handover step (2026-12-03), for the IT
 * Administrator and the General Manager alike. Pair it with stepUpLimiter
 * (five wrong passwords in 15 minutes and the action waits).
 *
 * The password is read from `req.body.password` and removed from the body
 * before the next handler, so it is never validated, logged or stored further.
 */
export function requirePassword(action: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const password = typeof body.password === 'string' ? body.password : ''
    delete body.password
    req.body = body

    if (!password) {
      res.status(400).json({ status: 'error', code: 'PASSWORD_REQUIRED', message: 'Enter your password.' })
      return
    }
    if (password.length > 200) {
      res.status(400).json({ status: 'error', code: 'WRONG_PASSWORD', message: 'That password is not correct.' })
      return
    }

    const user = req.user
    if (!user?.sub) {
      res.status(401).json({ status: 'error', message: 'Not signed in.' })
      return
    }

    try {
      // The email on record now, not the one in the token (it may have changed).
      const { data: row } = await supabase.from('users').select('email').eq('user_id', user.sub).maybeSingle()
      const email = row?.email ?? user.email
      if (!email || !(await passwordMatches(email, password))) {
        logSystem({
          log_level: 'warn', event_type: 'auth_event', source: 'step-up.middleware',
          message: `${action} refused: wrong password for ${email} (${user.sub})`,
        })
        res.status(400).json({ status: 'error', code: 'WRONG_PASSWORD', message: 'That password is not correct.' })
        return
      }
    } catch (err) {
      console.error('STEP-UP PASSWORD CHECK ERROR:', err)
      res.status(500).json({ status: 'error', message: 'Could not check your password. Try again.' })
      return
    }
    next()
  }
}
