import { Request, Response } from 'express'
import * as AuthService from '../../services/auth/auth.service.js'
import { hashToken } from '../../services/auth/auth.service.js'
import crypto from 'crypto'
import { describeRequestLocation } from '../../lib/ip-location.js'

const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: IS_PRODUCTION,
  sameSite: 'strict' as const,
  path: '/',
}

const ACCESS_COOKIE_OPTIONS = {
  ...COOKIE_OPTIONS,
  maxAge: 15 * 60 * 1000,
}

const REFRESH_COOKIE_OPTIONS = {
  ...COOKIE_OPTIONS,
  maxAge: 7 * 24 * 60 * 60 * 1000,
}

function clearAuthCookies(res: Response) {
  res.clearCookie('access_token', COOKIE_OPTIONS)
  res.clearCookie('refresh_token', COOKIE_OPTIONS)
}

/**
 * Issue the double-submit CSRF cookie.
 *
 * Deliberately NOT httpOnly: the point of the pattern is that the page can read
 * this value and echo it in a header, which an attacker on another origin cannot
 * do. The paired check lives in `verifyCsrfToken`.
 */
function issueCsrfCookie(res: Response): void {
  const token = crypto.randomBytes(32).toString('hex')
  res.cookie('csrf_token', token, {
    httpOnly: false,
    secure: IS_PRODUCTION,
    sameSite: 'strict' as const,
    maxAge: 24 * 60 * 60 * 1000,
    path: '/',
  })
}

export function getCsrfToken(req: Request, res: Response) {
  issueCsrfCookie(res)
  res.status(200).json({ status: 'success' })
}

export async function getAuthStatus(req: Request, res: Response) {
  try {
    const { email } = req.body
    const status = await AuthService.getAuthStatus(email)
    res.status(200).json({ status: 'success', data: status })
  } catch (err: unknown) {
    console.error('AUTH STATUS ERROR:', err)
    res.status(200).json({ status: 'success', data: { locked: false } })
  }
}

/** Sign-in email step: does this address have an account? */
export async function checkEmail(req: Request, res: Response) {
  try {
    const registered = await AuthService.isEmailRegistered(req.body.email)
    // Read by emailCheckLimiter: only "no account" answers count against the network.
    res.locals.emailRegistered = registered
    res.status(200).json({ status: 'success', data: { registered } })
  } catch (err: unknown) {
    console.error('CHECK EMAIL ERROR:', err)
    res.status(500).json({ status: 'error', message: 'Could not check this email. Please try again.' })
  }
}

export async function requestOtp(req: Request, res: Response) {
  try {
    await AuthService.requestOtp(req.body)
    res.status(200).json({
      status: 'success',
      message: 'If that email is registered, a login code has been sent.',
    })
  } catch (err: unknown) {
    if (err instanceof Error && (err as any).code === 'OTP_COOLDOWN') {
      res.status(429).json({
        status: 'error',
        code: 'OTP_COOLDOWN',
        retryAfter: (err as any).retryAfter,
        message: err.message,
      })
      return
    }

    const message = err instanceof Error ? err.message : 'Failed to send code'
    console.error('OTP REQUEST ERROR:', {
      message,
      body: { email: req.body?.email },
      timestamp: new Date().toISOString(),
      error: err,
    })
    res.status(500).json({
      status: 'error',
      message: 'Failed to send code. Please check your email address and try again.',
    })
  }
}

export async function verifyOtp(req: Request, res: Response) {
  try {
    const userAgent = req.headers['user-agent']
    const data = await AuthService.verifyOtp(req.body, userAgent)

    const isMobile = req.body.platform === 'mobile'
    if (!isMobile) {
      issueCsrfCookie(res)
      res.cookie('access_token',  data.accessToken,  ACCESS_COOKIE_OPTIONS)
      res.cookie('refresh_token', data.refreshToken, REFRESH_COOKIE_OPTIONS)
    }

    res.status(200).json({
      status: 'success',
      data: {
        user:         data.user,
        expiresAt:    data.accessExpiresAt,
        accessToken:  data.accessToken,
        refreshToken: data.refreshToken,
      },
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid or expired code'
    console.error('OTP VERIFICATION ERROR:', err)
    res.status(401).json({ status: 'error', message })
  }
}

export async function loginWithPassword(req: Request, res: Response) {
  try {
    const userAgent = req.headers['user-agent']
    const data = await AuthService.loginWithPassword(req.body, userAgent)

    const isMobile = req.body.platform === 'mobile'
    if (!isMobile) {
      issueCsrfCookie(res)
      res.cookie('access_token',  data.accessToken,  ACCESS_COOKIE_OPTIONS)
      res.cookie('refresh_token', data.refreshToken, REFRESH_COOKIE_OPTIONS)
    }

    res.status(200).json({
      status: 'success',
      data: {
        user:         data.user,
        expiresAt:    data.accessExpiresAt,
        accessToken:  data.accessToken,
        refreshToken: data.refreshToken,
      },
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid credentials'
    const code    = (err as { code?: unknown })?.code
    // Not a failure: the password was right and the emailed code is the next step.
    if (code === 'EMAIL_CODE_REQUIRED') {
      res.status(401).json({ status: 'error', message, code })
      return
    }
    console.error('PASSWORD LOGIN ERROR FULL:', err)
    res.status(401).json({ status: 'error', message })
  }
}

export async function refreshToken(req: Request, res: Response) {
  try {
    const token = req.cookies.refresh_token ?? req.body.refreshToken
    if (!token) {
      res.status(401).json({ status: 'error', message: 'No refresh token provided' })
      return
    }

    // Rotation is opt-in (2026-11-14): only clients that store the new refresh
    // token ask for it. Older app builds send no flag and keep their token.
    const data = await AuthService.refreshAccessToken(token, { rotate: req.body?.rotate === true })

    const isMobile = !!req.body.refreshToken && !req.cookies.refresh_token
    if (!isMobile) {
      issueCsrfCookie(res)
      res.cookie('access_token', data.accessToken, ACCESS_COOKIE_OPTIONS)
      if (data.refreshToken && data.refreshExpiresAt) {
        res.cookie('refresh_token', data.refreshToken, {
          ...COOKIE_OPTIONS,
          maxAge: Math.max(0, new Date(data.refreshExpiresAt).getTime() - Date.now()),
        })
      }
    }

    res.status(200).json({
      status: 'success',
      data: {
        expiresAt:   data.accessExpiresAt,
        accessToken: data.accessToken,
        ...(data.refreshToken && {
          refreshToken:     data.refreshToken,
          refreshExpiresAt: data.refreshExpiresAt,
        }),
      },
    })
  } catch (err: unknown) {
    // A passing failure (database or network hiccup) is not a dead session:
    // answer 503 and keep the cookies, so the browser retries instead of
    // signing the user out. Only a real refusal is a 401.
    if (!AuthService.isSessionInvalidError(err)) {
      console.error('TOKEN REFRESH ERROR (temporary):', err)
      res.status(503).json({ status: 'error', message: 'Could not refresh the session right now. Please try again.' })
      return
    }
    const message = err instanceof Error ? err.message : 'Session expired. Please log in again.'
    const errCode = (err as { code?: string })?.code
    const code    = errCode === 'SESSION_REPLACED' || errCode === 'ACCOUNT_INACTIVE'
      || errCode === 'SESSION_REUSED' || errCode === 'CONTRACT_ENDED' || errCode === 'NO_ACTIVE_ASSIGNMENT' ? errCode : undefined
    if (!code) console.error('TOKEN REFRESH ERROR:', err)
    clearAuthCookies(res)
    res.status(401).json({ status: 'error', ...(code && { code }), message })
  }
}

export async function logout(req: Request, res: Response) {
  try {
    const cookieToken = req.cookies.access_token
    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null
    const token = cookieToken ?? bearerToken

    if (token) {
      const tokenHash = hashToken(token)
      await AuthService.logout(tokenHash)
    }

    clearAuthCookies(res)
    res.status(200).json({ status: 'success', message: 'Logged out successfully' })
  } catch (err: unknown) {
    console.error('LOGOUT ERROR:', err)
    res.status(500).json({ status: 'error', message: 'Logout failed' })
  }
}

export async function logoutAll(req: Request, res: Response) {
  try {
    if (!req.user) {
      res.status(401).json({ status: 'error', message: 'Not authenticated' })
      return
    }
    await AuthService.logoutAll(req.user.sub)
    clearAuthCookies(res)
    res.status(200).json({ status: 'success', message: 'Logged out from all devices' })
  } catch (err: unknown) {
    console.error('LOGOUT ALL ERROR:', err)
    res.status(500).json({ status: 'error', message: 'Failed to logout from all devices' })
  }
}

export async function me(req: Request, res: Response) {
  try {
    const userId = req.user?.sub
    if (!userId) {
      res.status(401).json({ status: 'error', message: 'Unauthorized' })
      return
    }
    const user = await AuthService.getMe(userId)
    // The web shows the IT Administrator pages to the Company Administrator who
    // is standing in for a departed IT Administrator (lib/it-standin.ts).
    res.status(200).json({ status: 'success', data: { ...user, it_standin: !!req.user?.it_standin } })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal server error'
    console.error('ME ERROR:', err)
    res.status(500).json({ status: 'error', message })
  }
}



export async function profile(req: Request, res: Response) {
  try {
    const data = await AuthService.getProfile(req.user!.sub)
    res.status(200).json({ status: 'success', data })
  } catch (err: unknown) {
    console.error('PROFILE ERROR:', err)
    res.status(500).json({ status: 'error', message: 'Could not load your profile.' })
  }
}

export async function changePassword(req: Request, res: Response) {
  try {
    const userId   = req.user!.sub
    const { password } = req.body

    if (!password || typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ status: 'error', message: 'Password must be at least 8 characters.' })
      return
    }

    // Roughly where the change came from, for the confirmation emails. Never
    // the IP itself; see lib/ip-location.ts.
    const location = await describeRequestLocation(req)
    await AuthService.changePassword(userId, password, location)
    res.status(200).json({ status: 'success', message: 'Password updated successfully.' })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to update password'
    if ((err as any)?.code === 'PASSWORD_CHANGE_NOT_ALLOWED') {
      res.status(403).json({ status: 'error', code: 'PASSWORD_CHANGE_NOT_ALLOWED', message })
      return
    }
    if ((err as any)?.code === 'PASSWORD_UNCHANGED') {
      res.status(400).json({ status: 'error', code: 'PASSWORD_UNCHANGED', message })
      return
    }
    console.error('CHANGE PASSWORD ERROR:', err)
    res.status(500).json({ status: 'error', message })
  }
}