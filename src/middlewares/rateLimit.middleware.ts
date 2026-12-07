import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { clientIp } from '../lib/client-ip.js'
import { createHash } from 'crypto'
import { logSystem } from '../lib/log-system.js'
import { SharedRateLimitStore } from '../lib/shared-rate-limit.js'
import { openGrant } from '../lib/file-links.js'

/**
 * Shared handler for every limiter below.
 *
 * A tripped limit is a system event, not an audit one: nobody did anything to a
 * business record, but a burst against the auth or reset endpoints is the
 * earliest signal of an attack and it previously left no trace at all. The
 * limiter's own `message` is still what the client receives — this only adds
 * the durable record beside it.
 */
export function limitTripped(source: string, level: 'warn' | 'error' = 'warn') {
  return (req: any, res: any, _next: any, options: any) => {
    logSystem({
      log_level:  level,
      event_type: 'auth_event',
      source:     `rate-limit.${source}`,
      message:    `Rate limit tripped on ${req.method} ${req.originalUrl}`,
      metadata:   { limit: options?.limit ?? options?.max ?? null },
    })
    const body = typeof options?.message === 'string' ? { status: 'error', message: options.message } : options?.message
    // How long until this key's window resets, so a client can count down
    // instead of retrying blind — every retry inside the window is refused too.
    const resetTime: Date | undefined = req.rateLimit?.resetTime
    const retryAfter = resetTime ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : undefined
    res.status(options?.statusCode ?? 429).json({
      ...body,
      code: body?.code ?? 'RATE_LIMITED',
      ...(retryAfter ? { retryAfter } : {}),
    })
  }
}

/**
 * Every limiter answers in the app's error shape, never the library's default.
 *
 * express-rate-limit replies with PLAIN TEXT unless told otherwise, and every
 * client here reads `response.data.message`. Against a text body that is
 * undefined, so the user was shown axios's own string — "Request failed with
 * status code 429" — which tells them nothing and reads like a crash. A limit
 * that is hit should say what happened in a sentence someone can act on.
 */
const limitMessage = (message: string) => ({ status: 'error', message })

export const globalLimiter = rateLimit({
  handler: limitTripped('globalLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests from this network. Please try again in a few minutes.'),
})

/**
 * The ceiling for ordinary signed-in use — nearly every authenticated route in
 * the system shares it.
 *
 * It is a backstop against a runaway client, NOT a quota on working. It used to
 * be 100 per 15 minutes, which sounds generous until you notice this single
 * budget covers ~70 route usages across bookings, driver, notifications,
 * uploads, directions and history: a screen that loads half a dozen endpoints
 * spends it in fifteen screens, and the app then starts refusing the user their
 * own data mid-shift. That is a broken app, not a protected one — and it is what
 * a driver hit simply by opening bookings a few times.
 *
 * At this budget a person cannot reach the limit by using the product; only a
 * loop can, and a loop reaches it quickly. Abuse that actually needs a tight
 * ceiling — signing in, resetting a password, raising an emergency — has its own
 * limiter below, sized for that specific risk.
 */
/*
 * Where the limits count. The sign-in family (stepUp, auth, failedSignInIp,
 * authStatus, passwordReset, resetRequestIp, passkey*, contactForm) and the
 * assistant limits count in rate_limit_counters (SharedRateLimitStore), so a
 * deploy does not hand a password guesser a fresh allowance and every server
 * sees one count. Those requests are rare and already touch the database. The
 * high-traffic backstops (global, authenticated, admin, tracking, emergency,
 * session, files, messaging) count in each server's memory on purpose: a
 * database write on every request would slow every screen.
 */

export const authenticatedLimiter = rateLimit({
  handler: limitTripped('authenticatedLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests. Please wait a moment and try again.'),
})

/**
 * Every staff route under /api/admin (196 of them: modules, lists, exports),
 * which had no limit at all. Per account, with its own budget so staff screens
 * don't spend the allowance bookings, messages and notifications share. Like
 * authenticatedLimiter it is a backstop against a loop or a stolen session, not
 * a quota: 2,000 in 15 minutes is two requests a second without a break.
 */
export const adminLimiter = rateLimit({
  handler: limitTripped('adminLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests. Please wait a moment and try again.'),
})

/**
 * Session upkeep that runs before (or without) a signed-in request: token
 * refresh and the CSRF cookie. Neither can be guessed, so this only stops a
 * flood. Per address and high, because a whole office shares one address and
 * each open tab refreshes on its own.
 */
export const sessionLimiter = rateLimit({
  handler: limitTripped('sessionLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests from this network. Please try again in a few minutes.'),
})

/**
 * Opening a stored file (GET /api/files/:id/:name): each one is a read from R2.
 * Per account: the session's, or the one a web pass was signed for (its
 * signature is checked here, so it can't be forged). A request with neither
 * counts per address, a little higher since an office shares one. A page of
 * photos is a few dozen requests; a video adds a few per seek.
 */
function fileKey(req: any): string {
  const g = typeof req.query?.g === 'string' ? req.query.g : ''
  const pass = g ? openGrant(g) : null
  if (pass?.userId) return 'u:' + pass.userId
  if (req.user?.sub) return 'u:' + req.user.sub
  return 'ip:' + ipKeyGenerator(clientIp(req))
}
export const filesLimiter = rateLimit({
  handler: limitTripped('filesLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: (req) => (fileKey(req).startsWith('ip:') ? 1500 : 1000),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: fileKey,
  message: limitMessage('Too many files opened. Please wait a moment and try again.'),
})

/**
 * Every /api/messaging route shares this budget, sends included. A backstop
 * against a runaway client, not a quota on working: opening one chat costs 2–4
 * requests, so 60 a minute was reached by someone clicking through their chats.
 * 300 is only reachable by a loop. Spam is held by messagingSendLimiter (30).
 */
export const messagingReadLimiter = rateLimit({
  handler: limitTripped('messaging.read', 'warn'),
  windowMs: 60_000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests, please slow down.'),
})

export const messagingSendLimiter = rateLimit({
  handler: limitTripped('messaging.send', 'warn'),
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('You are sending messages too fast. Please wait a moment.'),
})

/**
 * Position pings, which are far too frequent for `authenticatedLimiter`.
 *
 * A driver approaching a stop sends one every 5 s — 180 in the window, against
 * that limiter's ceiling of 100 for everything a session does. This budget is
 * that worst case with room for reconnect bursts, and still low enough to stop a
 * device stuck in a send loop. Keyed per user, so one bad handset cannot spend
 * the fleet's allowance.
 */
export const trackingLimiter = rateLimit({
  handler: limitTripped('trackingLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 400,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('Position updates are coming in too fast. Tracking will resume shortly.'),
})

/**
 * The SOS quick alert, and anything else that raises an emergency.
 *
 * Carved out of `authenticatedLimiter` because that budget — 100 requests per
 * 15 minutes across every driver route — is spent by ORDINARY use: opening
 * bookings, reading trips, pulling the reports list. A driver who has been
 * working normally for a quarter of an hour can arrive at an emergency with
 * nothing left, and be told "too many requests" by the one call in this system
 * that must never be refused.
 *
 * The ceiling is high enough that no genuine emergency can reach it — nobody
 * files thirty incidents in fifteen minutes — and low enough to stop a handset
 * stuck in a send loop from flooding the responders' notifications. Keyed per
 * user, so one device cannot spend the fleet's allowance.
 */
export const emergencyLimiter = rateLimit({
  handler: limitTripped('emergencyLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: limitMessage('Several alerts have already been sent from this device. If this is still an emergency, call dispatch directly.'),
})

/**
 * A signed-in user re-entering their own password to confirm a high-risk action
 * (the General Manager revoking the IT Administrator, 2026-12-01). Keyed per
 * user, failures only: five wrong passwords in 15 minutes and the action waits,
 * so a stolen session cannot guess its way through.
 */
export const stepUpLimiter = rateLimit({
  handler: limitTripped('stepUpLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('stepUpLimiter'),
  keyGenerator: (req) => 'step:' + (req.user?.sub ?? ipKeyGenerator(clientIp(req))),
  message: limitMessage('Too many wrong passwords. Wait 15 minutes and try again.'),
})

export const authLimiter = rateLimit({
  handler: limitTripped('authLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('authLimiter'),
  keyGenerator: (req) => {
    const email = req.body?.email
    if (email && typeof email === 'string') return email.toLowerCase().trim()
    return ipKeyGenerator(clientIp(req))
  },
  message: { status: 'error', message: 'Too many requests, please try again later.' },
})

/**
 * Wrong passwords and wrong codes from one network address, across every account.
 *
 * authLimiter counts per email, which stops guessing at one account but not one
 * address working through a list of them, or locking everyone it knows out in
 * turn (security review 2026-11-19, F-02). Only failures count
 * (skipSuccessfulRequests), so a busy office signing in correctly never touches
 * it; the ceiling stays high because an office or a mobile carrier shares one
 * address (the per-identifier rule in docs/loophole-register.md). One instance
 * shared by /login and /verify-otp, so both kinds of guess draw on one budget.
 */
export const failedSignInIpLimiter = rateLimit({
  handler: limitTripped('failedSignInIpLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 100,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('failedSignInIpLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many failed sign-in attempts from this network. Please try again in a few minutes.'),
})

/**
 * The sign-in email step (POST /auth/check-email), which says whether an address
 * has an account (user 2026-12-07, like Google / Microsoft / Amazon). Only
 * "no account" answers count: someone working through a list of guesses mostly
 * gets those, while a real person's own address costs nothing, so an office or
 * mobile carrier sharing one address is not blocked by its own staff signing in.
 * 20 unknown emails per 15 minutes per network address.
 */
export const emailCheckLimiter = rateLimit({
  handler: limitTripped('emailCheckLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.locals.emailRegistered === true,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('emailCheckLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many email checks from this network. Please try again in a few minutes.'),
})

/**
 * The sign-in screens' lock check (POST /auth/status), which had no limit at all.
 * It no longer says whether an email has an account, so this is a flood
 * backstop: high, per address, because a sign-in calls it several times.
 */
export const authStatusLimiter = rateLimit({
  handler: limitTripped('authStatusLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('authStatusLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many requests from this network. Please try again in a few minutes.'),
})

/**
 * Password reset link endpoints (verify + complete).
 *
 * These carry a token, never an email, so `authLimiter` fell back to keying them
 * by IP — and its 10-per-15-minutes then covered every reset happening behind
 * that address. The reset page verifies the token on mount, so ten page loads
 * exhausted it and the user was locked out of finishing their own reset, in some
 * cases after they had already typed a new password. Behind office NAT or
 * carrier CGNAT, ten was the budget for the entire building.
 *
 * Keying on the token fixes both: a shared address no longer pools, because each
 * person holds a different link. Guessing is not what this defends against — the
 * token is 256 bits of CSPRNG and cannot be brute-forced at any request rate —
 * so the ceiling only has to stop a loop hammering the endpoint.
 *
 * The key is a hash of the token, so the reset secret is not sitting in the
 * limiter's in-memory store as a lookup key.
 */
export const passwordResetLimiter = rateLimit({
  handler: limitTripped('passwordResetLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('passwordResetLimiter'),
  keyGenerator: (req) => {
    const token = req.body?.token
    if (token && typeof token === 'string') {
      return 'tok:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
    }
    return ipKeyGenerator(clientIp(req))
  },
  message: { status: 'error', message: 'Too many attempts on this reset link. Please try again later.' },
})

/**
 * A per-IP ceiling for raising reset requests, stacked on top of the per-email
 * `authLimiter`.
 *
 * Keying only by email meant one address could fire an unlimited number of
 * requests as long as each named a different account — enough to put a pending
 * request and a notification fan-out against every staff address someone knows.
 * The open-request index and the re-notify cooldown bound the damage, but
 * nothing bounded the traffic. This does, while staying well clear of a genuine
 * office where several people are locked out at once.
 */
export const resetRequestIpLimiter = rateLimit({
  handler: limitTripped('resetRequestIpLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('resetRequestIpLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: { status: 'error', message: 'Too many requests, please try again later.' },
})

/**
 * Passkey enrolment (verify-invite, options, verify).
 *
 * Keyed on the enrolment token for the same reason `passwordResetLimiter` is:
 * these bodies carry a token and no email, so an IP key would pool every driver
 * behind one vendor's office connection into a single budget. A subcontractor
 * setting up on site should not be locked out because a colleague did it first.
 *
 * The budget is generous because one legitimate enrolment is several requests —
 * verify the invite, fetch options, submit the response — and a driver who
 * fumbles the biometric prompt will repeat the last two.
 */
export const passkeyEnrollLimiter = rateLimit({
  handler: limitTripped('passkeyEnrollLimiter', 'error'),
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('passkeyEnrollLimiter'),
  keyGenerator: (req) => {
    const token = req.body?.token
    if (token && typeof token === 'string') {
      return 'pk:' + createHash('sha256').update(token).digest('hex').slice(0, 32)
    }
    return ipKeyGenerator(clientIp(req))
  },
  message: { status: 'error', message: 'Too many attempts on this setup link. Please try again later.' },
})

/**
 * Passkey sign-in (options + verify).
 *
 * Necessarily per-IP: a discoverable-credential sign-in sends no email and no
 * token — that is the point, it is what removes the enumeration surface — so
 * there is nothing else to key on. Sized for a shared vendor yard rather than a
 * single handset, since several drivers may sign in from the same connection at
 * the start of a shift.
 */
/**
 * Passkey sign-in, step 1: hand out a challenge. The request carries no
 * identity (the phone picks the passkey afterwards), so it can only be counted
 * per network address. Everyone in one office, or many drivers behind one
 * mobile carrier address, shares it, so the ceiling is high: it only stops a
 * flood. Guessing is not possible here; the signature is checked in step 2.
 */
export const passkeyOptionsLimiter = rateLimit({
  handler: limitTripped('passkeyOptionsLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('passkeyOptionsLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: { status: 'error', message: 'Too many sign-in attempts. Please try again in a few minutes.' },
})

/**
 * Passkey sign-in, step 2: check the signed answer. Counted per PASSKEY (its
 * credential id), the way the reset limit counts per link, so one person's
 * failed tries never lock out the next person on the same network. A request
 * without a credential id falls back to the network address.
 */
export const passkeyAuthLimiter = rateLimit({
  handler: limitTripped('passkeyAuthLimiter', 'error'),
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('passkeyAuthLimiter'),
  keyGenerator: (req) => {
    const id = req.body?.credential?.id
    if (typeof id === 'string' && id.length > 0 && id.length <= 1024) return `passkey:${id}`
    return ipKeyGenerator(clientIp(req))
  },
  message: { status: 'error', message: 'Too many sign-in attempts. Please try again in a few minutes.' },
})

/**
 * The landing-page contact form (POST /api/public/contact).
 *
 * Unauthenticated and it sends an email, so it is the one public write an
 * outsider could turn into an inbox flood. Five an hour per network is far more
 * than one real enquiry needs — someone fixing a typo and resending included.
 */
export const contactFormLimiter = rateLimit({
  handler: limitTripped('contactFormLimiter', 'warn'),
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('contactFormLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('You have sent several messages already. Please wait a while, or email or call us directly.'),
})

/**
 * Who a landing-page visitor is, for the assistant's limit: the random id the
 * page keeps in that browser (lib/support/visitorId.ts on the web), else the
 * network address. Counting by browser instead of by address is what keeps
 * strangers apart behind one office connection or one mobile carrier address
 * (Globe / Smart share addresses across many phones). The id proves nothing:
 * a bot can send a new one every time, which is why the per-address ceiling,
 * Turnstile and the daily cap sit beside it.
 */
const VISITOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function visitorKey(req: any): string {
  const id = req.body?.visitor_id
  if (typeof id === 'string' && VISITOR_ID.test(id)) return 'v:' + id.toLowerCase()
  return 'ip:' + ipKeyGenerator(clientIp(req))
}

/**
 * The client help assistant's AI answers (POST /support/assistant). Each one is
 * a paid Gemini call, so it gets its own ceiling per account: far more than a
 * person typing questions asks, low enough that a script can't run up the bill.
 *
 * Counted in the shared store (rate_limit_counters), so a redeploy does not
 * reset it and every server sees one count. Over it the web says so, with the
 * time it lifts, and falls back to the keyword answers and "Talk to our team".
 */
export const assistantLimiter = rateLimit({
  handler: limitTripped('assistantLimiter', 'warn'),
  windowMs: 60 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('assistant.client'),
  keyGenerator: (req) => req.user?.sub ?? ipKeyGenerator(clientIp(req)),
  message: { status: 'error', scope: 'hour', message: 'The assistant has answered a lot of questions from this account. Please try again later, or talk to our team.' },
})

/**
 * The landing page help assistant's AI answers (POST /public/assistant), for
 * visitors who are not signed in: 20 an hour per browser (visitorKey). A daily
 * cap for all visitors together sits in assistant.service. Shared store, as
 * above.
 */
export const publicAssistantLimiter = rateLimit({
  handler: limitTripped('publicAssistantLimiter', 'warn'),
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('assistant.visitor'),
  keyGenerator: visitorKey,
  message: { status: 'error', scope: 'hour', message: 'The assistant has answered a lot of questions from this browser. Please try again later, or send us a message.' },
})

/**
 * The backstop per network address for the same route: a bot that sends a new
 * visitor id with every question still stops here. High, because one office or
 * one carrier address can hold many real visitors.
 */
export const publicAssistantIpLimiter = rateLimit({
  handler: limitTripped('publicAssistantIpLimiter', 'warn'),
  windowMs: 60 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('assistant.visitor-ip'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: { status: 'error', scope: 'hour', message: 'The assistant has answered a lot of questions from this network. Please try again later, or send us a message.' },
})

/**
 * The client data export link (GET /api/data-export/:token, no session: the
 * emailed token is the permission). The token has 256 bits, so guessing is not
 * the worry; this stops a script from re-downloading a large zip in a loop.
 * 30 per 15 minutes per network covers a client retrying a broken download.
 */
export const dataExportLimiter = rateLimit({
  handler: limitTripped('dataExportLimiter', 'warn'),
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new SharedRateLimitStore('dataExportLimiter'),
  keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
  message: limitMessage('Too many download attempts. Please wait 15 minutes and try again.'),
})
