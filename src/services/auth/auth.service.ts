import crypto from 'crypto'
import { contractStatus, contractStatusForUser, contractEndedError } from '../../lib/contract-status.js'
import { vendorMayUseApp, forgetVendorAccess, noActiveAssignmentError, NO_ACTIVE_ASSIGNMENT, NO_ACTIVE_ASSIGNMENT_MESSAGE } from '../../lib/vendor-access.js'
import { phDay } from '../../lib/ph-date.js'
import { daysBetween } from '../../lib/registration-expiry.js'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import type { SignOptions } from 'jsonwebtoken'
import * as AuthModel from '../../models/auth/auth.model.js'
import {
  formatManilaTimestamp,
  sendOtpEmail,
  sendPasswordChangedEmail,
  sendPasswordResetAlertEmail,
} from '../../lib/mailer.js'
import { supabase, supabaseAnon } from '../../lib/supabase.js'
import { isManagedRole } from '../../constants/modules.js'
import { getSessionPermissions } from '../admin/permissions.service.js'
import { closeResetRequestsFor } from './reset-request-cleanup.js'
import { completeHandoverOnConfirm } from '../admin/it-admin.service.js'
import { logEvent } from '../../lib/log-event.js'
import { logSystem } from '../../lib/log-system.js'
import { notifySessionReuse } from '../notification/session-reuse-notify.service.js'
import { notifyAccountLocked } from '../notification/account-locked-notify.service.js'
import {
  RequestOtpInput,
  VerifyOtpInput,
  AuthResponse,
  AuthStatusResponse,
  UserRole,
  Platform,
} from '../../types/auth.types.js'

const JWT_SECRET         = process.env.JWT_SECRET!
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET!
const TOKEN_PEPPER       = process.env.TOKEN_PEPPER

const JWT_EXPIRES_IN      = (process.env.JWT_EXPIRES_IN     ?? '15m') as SignOptions['expiresIn']
const JWT_REFRESH_EXPIRES = (process.env.JWT_REFRESH_EXPIRES ?? '7d') as SignOptions['expiresIn']

const OTP_RATE_LIMIT    = 10
const OTP_WINDOW_MINS   = 15
const OTP_COOLDOWN_SECS = 60
const MAX_OTP_ATTEMPTS  = 3
const OTP_EXPIRY_MINS   = 5
const BCRYPT_ROUNDS     = 12
const ACCOUNT_LOCK_MINS = 3

// One answer for every wrong guess, whether or not the email has an account
// (OWASP Authentication Cheat Sheet): a different message for a real account,
// or an "attempts remaining" count only a real account can have, tells a
// stranger which addresses are worth attacking. Security review 2026-11-19.
const WRONG_PASSWORD_MESSAGE = 'Incorrect email or password.'
const WRONG_CODE_MESSAGE     = 'Incorrect or expired code.'

const MAX_LOCKUPS       = 3

/**
 * Lock the account for ACCOUNT_LOCK_MINS after MAX_OTP_ATTEMPTS wrong guesses,
 * and for good on the MAX_LOCKUPS-th lock (9 wrong guesses with no successful
 * sign-in in between; a success resets the count). A permanent lock is undone
 * by a password reset.
 *
 * Kept on purpose (user 2026-11-19), knowing the trade-off: attempts count per
 * account from any network address, so someone who knows an email can lock its
 * owner out until a reset (Microsoft Entra, Okta and NIST SP 800-63B 5.2.2 use
 * only short, growing locks for that reason). Layers on top:
 * failedSignInIpLimiter caps wrong guesses per address across all accounts, and
 * every permanent lock is a critical System Logs row plus an audit row, and the
 * IT Administrator and the owner are told (notifyAccountLocked).
 */
async function lockAfterFailures(
  user: { user_id: string; email: string; first_name: string | null; last_name: string | null; role: string },
  email: string,
  ctx: { device_info?: string; user_agent?: string },
  kind: 'password' | 'code',
): Promise<never> {
  const lockupCount = await AuthModel.incrementLockupCount(user.user_id)

  if (lockupCount >= MAX_LOCKUPS) {
    await AuthModel.permanentlyLockUser(user.user_id)
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: ctx.device_info, user_agent: ctx.user_agent,
      attempt_status: 'failed_permanently_locked',
      failure_reason: `Account permanently locked after ${MAX_LOCKUPS} lockout cycles`,
    })
    // Both feeds: that the account is locked is a business fact someone will
    // have to undo; how it got there is diagnostics.
    logEvent({
      user_id:     user.user_id,
      log_type:    'auth',
      action:      'account_permanently_locked',
      description: `${email} permanently locked after ${MAX_LOCKUPS} lockout cycles`,
    })
    logSystem({
      log_level:  'critical',
      event_type: 'auth_event',
      source:     'auth.service',
      message:    `Account permanently locked: ${email}`,
      metadata:   { lockup_count: lockupCount, max_lockups: MAX_LOCKUPS, kind },
    })
    // Tell the IT Administrator (in-app + push) and the owner (email). Never
    // holds up the answer; a failed send is logged, the lock stands.
    void notifyAccountLocked(user).catch((err) => logSystem({
      log_level:  'error',
      event_type: 'auth_event',
      source:     'auth.service',
      message:    `Account-locked notice failed for ${email}: ${(err as Error)?.message ?? err}`,
    }))
    throw new Error('Account permanently locked. Request a password reset to regain access.')
  }

  const lockUntil   = new Date(Date.now() + ACCOUNT_LOCK_MINS * 60 * 1000)
  await AuthModel.lockUserAccount(user.user_id, lockUntil)
  await AuthModel.createLoginHistory({
    user_id: user.user_id, email,
    device_info: ctx.device_info, user_agent: ctx.user_agent,
    attempt_status: 'failed_locked',
    failure_reason: `Account locked for ${ACCOUNT_LOCK_MINS} minutes after ${MAX_OTP_ATTEMPTS} wrong ${kind === 'code' ? 'codes' : 'passwords'} (lockout ${lockupCount})`,
  })
  // A lockout is one of the cases that legitimately belongs in BOTH feeds:
  // that the account was locked is a business fact; how it got there is
  // diagnostics.
  logEvent({
    user_id:     user.user_id,
    log_type:    'auth',
    action:      'account_locked',
    description: `${email} locked until ${lockUntil.toISOString()} (lockout ${lockupCount})`,
  })
  logSystem({
    log_level:  'warn',
    event_type: 'auth_event',
    source:     'auth.service',
    message:    `Account temporarily locked: ${email}`,
    metadata:   { lockup_count: lockupCount, lock_until: lockUntil.toISOString(), kind },
  })
  throw new Error(`Too many failed attempts. Account temporarily locked for ${ACCOUNT_LOCK_MINS} minutes.`)
}

const PLATFORM_RESTRICTIONS: Record<UserRole, Platform[]> = {
  admin:            ['web'],
  driver:           ['mobile'],
  general_manager:  ['web'],
  fleet_manager:      ['web'],
  operations_manager: ['web'],
  it_admin:         ['web'],
  client:           ['web'],
}

function isRoleAllowedOnPlatform(role: string, platform: Platform): boolean {
  const allowedPlatforms = PLATFORM_RESTRICTIONS[role as UserRole] ?? []
  return allowedPlatforms.includes(platform)
}

const ROLE_PORTAL: Record<UserRole, string> = {
  admin:            '/portal/admin',
  general_manager:  '/portal/general_manager',
  fleet_manager:      '/portal/fleet_admin',
  operations_manager: '/portal/operations_admin',
  it_admin:         '/portal/it_admin',
  driver:           'mobile://navigation',
  client:           '/portal/client',
}

function generateOtp(): string {
  const buf = crypto.randomBytes(4)
  const num = buf.readUInt32BE(0) % 1_000_000
  return num.toString().padStart(6, '0')
}

export function hashToken(token: string): string {
  return crypto
    .createHash('sha256')
    .update(token + TOKEN_PEPPER)
    .digest('hex')
}

async function hashOtp(otp: string): Promise<string> {
  return bcrypt.hash(otp, BCRYPT_ROUNDS)
}

async function verifyOtpHash(otp: string, hash: string): Promise<boolean> {
  return bcrypt.compare(otp, hash)
}

function generateDeviceFingerprint(userAgent: string): string {
  return crypto
    .createHash('sha256')
    .update(userAgent)
    .digest('hex')
    .slice(0, 32)
}

function buildAuthResponse(
  user: { user_id: string; email: string; first_name: string | null; last_name: string | null; role: UserRole; status: string; must_change_password?: boolean; must_change_reason?: 'it_reset' | null },
  accessToken: string,
  refreshToken: string,
  accessExpiresAt: Date,
  refreshExpiresAt: Date,
): AuthResponse {
  return {
    accessToken,
    refreshToken,
    accessExpiresAt:  accessExpiresAt.toISOString(),
    refreshExpiresAt: refreshExpiresAt.toISOString(),
    user: {
      user_id:              user.user_id,
      email:                user.email,
      first_name:           user.first_name,
      last_name:            user.last_name,
      role:                 user.role,
      status:               user.status,
      must_change_password: user.must_change_password ?? false,
      // The forced-change screen says why: a new account, or an IT reset.
      must_change_reason:   user.must_change_password ? user.must_change_reason ?? null : null,
    },
    portalUrl: ROLE_PORTAL[user.role as UserRole] ?? '/portal',
  }
}

/** A new password that is the account's current one changes nothing, so it is refused. */
export function samePasswordError(): Error {
  const err = new Error('Your new password must be different from your current password.')
  ;(err as any).code = 'PASSWORD_UNCHANGED'
  return err
}

export async function changePassword(
  userId:      string,
  newPassword: string,
  /** Approximate place the change came from, for the emails only. Never stored. */
  location?:   string | null,
): Promise<void> {
  // Read before the update so we still know whether this was the forced
  // first-login change - clearMustChangePassword wipes that flag below.
  const user = await AuthModel.findUserById(userId)

  // Only the forced first-login change (must_change_password) may set a
  // password without the old one: the person just proved who they are with the
  // temporary password. Anyone else changes it through a reset link or code.
  // Without this, anyone at an unlocked, signed-in device could post a new
  // password and lock the owner out (OWASP: a password change needs the
  // current password or a proven reset flow). 2026-11-18.
  if (!user?.must_change_password) {
    throw Object.assign(
      new Error('Your password has already been set. To change it, sign out and use "Forgot password".'),
      { code: 'PASSWORD_CHANGE_NOT_ALLOWED' },
    )
  }

  if (await passwordMatches(user.email, newPassword)) throw samePasswordError()

  const { error } = await supabase.auth.admin.updateUserById(userId, {
    password: newPassword,
  })
  if (error) throw new Error(`Failed to update password: ${error.message}`)
  await AuthModel.clearMustChangePassword(userId)
  // Their password is new: an open reset request would only reset it again.
  void closeResetRequestsFor(userId, 'password_changed')

  // A replacement IT Admin setting their own password confirms the handover:
  // the previous IT Admin's render ends now (a no-op for anyone else).
  if (user?.role === 'it_admin' && user.must_change_password) await completeHandoverOnConfirm(userId)

  // Tell the account holder, as a completed reset does. afterReset=false because
  // this path neither signs out other devices nor lifts a lockout.
  if (user) {
    sendPasswordChangedEmail({
      to:         user.email,
      firstName:  user.first_name ?? null,
      changedAt:  formatManilaTimestamp(),
      location:   location ?? null,
      afterReset: false,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[change-password] confirmation email failed for ${user.email}:`, msg)
    })
  }

  // Company copy, same as a completed reset. Fire-and-forget: the password has
  // already changed, so a mail failure must not report this call as failed.
  if (user) {
    sendPasswordResetAlertEmail({
      userEmail: user.email,
      fullName:  [user.first_name, user.last_name].filter(Boolean).join(' ') || null,
      role:      user.role ?? null,
      changedAt: formatManilaTimestamp(),
      kind:      user.must_change_password ? 'first_login' : 'change',
      location:  location ?? null,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[change-password] company alert email failed for ${user.email}:`, msg)
    })
  }

  logEvent({
    user_id:  userId,
    log_type: 'auth',
    action:   'password_changed',
    // No password material, obviously — only that it happened and to whom.
    description: 'Account password changed',
  })
}

/** What the Profile page shows about the signed-in account (2026-11-07). */
export async function getProfile(userId: string) {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, phone, role, status, first_name, middle_name, last_name, suffix, created_at, last_login_at')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new Error('User not found')
  if (data.role !== 'client') return data

  // A client's Profile has a Contract validity card (2026-11-07): the company,
  // the last valid day, and days left counted in Philippine time.
  const { data: client, error: cErr } = await supabase
    .from('clients')
    .select('company_name, contract_valid_until')
    .eq('user_id', userId)
    .maybeSingle()
  if (cErr) throw cErr
  const today    = phDay()
  const contract = contractStatus(client?.contract_valid_until ?? null, today)
  return {
    ...data,
    company_name: client?.company_name ?? null,
    contract: {
      ...contract,
      today,
      days_left: contract.valid_until ? daysBetween(today, contract.valid_until) : null,
    },
  }
}


// ── Refresh-token rotation (2026-11-14) ─────────────────────────────────────
//
// Each refresh retires the refresh token it was given and hands out a new one
// (RFC 9700 §4.14.2; Auth0 and Okta "rotation with reuse detection"). A retired
// token that comes back after the grace period means two parties hold it, one of
// them not the user: every session of the account is ended.
//
// Grace period: a reply lost on weak signal, or two tabs refreshing at once,
// sends the retired token again within seconds. Inside the grace period that
// repeat gets the SAME new token back (Okta allows 0-60 s, Auth0 a "reuse
// interval"). 60 s suits drivers on weak provincial signal.
//
// Opt-in per request (`rotate: true`), because older app builds ignore a new
// refresh token in the reply and would keep sending the retired one. Kill
// switch: ROTATE_REFRESH_TOKENS=false (read on every call) turns rotation off;
// sessions then work exactly as before, with whatever token each client holds.
const ROTATION_GRACE_MS = 60 * 1000

// OFF by default since 2026-11-16 (user: "turn rotation off"): drivers were
// signed out when a refresh reply was lost on weak signal, and the driver app
// restored its sign-in token over the rotated one on every start. Set
// ROTATE_REFRESH_TOKENS=true to turn it back on.
function rotationEnabled(): boolean {
  return (process.env.ROTATE_REFRESH_TOKENS ?? 'false').toLowerCase() === 'true'
}

/**
 * A refresh token. `sid` names the session row; `jti` makes every token unique,
 * so two minted in the same second can never be byte-identical (a rotation must
 * always change the hash). The expiry is the session's fixed end, not "now + 7
 * days": rotating never lengthens a session.
 */
function signRefreshToken(
  user: { user_id: string; role: UserRole | string },
  sessionId: string,
  expiresAt: Date,
): string {
  return jwt.sign(
    {
      sub:  user.user_id,
      role: user.role,
      type: 'refresh',
      sid:  sessionId,
      jti:  crypto.randomBytes(16).toString('hex'),
      exp:  Math.floor(expiresAt.getTime() / 1000),
    },
    JWT_REFRESH_SECRET,
  )
}

// The newest refresh token is kept sealed on the row so a repeat inside the
// grace period can be answered with it. The key exists only on the server, so a
// copy of the database still holds no usable token.
function rotationKey(): Buffer {
  return crypto.createHash('sha256')
    .update(`refresh-rotation:${JWT_REFRESH_SECRET}:${TOKEN_PEPPER ?? ''}`)
    .digest()
}

function sealRotated(token: string): string {
  const iv     = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', rotationKey(), iv)
  const ct     = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return `v1.${iv.toString('base64url')}.${Buffer.concat([ct, cipher.getAuthTag()]).toString('base64url')}`
}

function openRotated(sealed: string | null): string | null {
  if (!sealed) return null
  const [v, ivPart, ctPart] = sealed.split('.')
  if (v !== 'v1' || !ivPart || !ctPart) return null
  try {
    const raw      = Buffer.from(ctPart, 'base64url')
    const decipher = crypto.createDecipheriv('aes-256-gcm', rotationKey(), Buffer.from(ivPart, 'base64url'))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/** The repeat of a just-retired token, answered with the token that replaced it. */
function graceReplay(row: AuthModel.RotationRow, presentedHash: string): string | null {
  if (row.previous_refresh_token !== presentedHash || !row.refresh_rotated_at) return null
  if (Date.now() - new Date(row.refresh_rotated_at).getTime() > ROTATION_GRACE_MS) return null
  return openRotated(row.rotated_refresh_token_enc)
}

function rowIsLive(row: AuthModel.RotationRow): boolean {
  return !row.revoked_reason
    && !!row.refresh_expires_at
    && new Date(row.refresh_expires_at).getTime() > Date.now()
}

async function createTokensAndSession(
  user: { user_id: string; role: UserRole; email: string },
  deviceInfo?: string,
): Promise<{ accessToken: string; refreshToken: string; accessExpiresAt: Date; refreshExpiresAt: Date }> {
  // Every sign-in path (password, emailed code, passkey) mints its session
  // here, after the credential checked out: a client whose contract ended more
  // than 7 days ago is refused (lib/contract-status, 2026-11-07).
  if (user.role === 'client') {
    const contract = await contractStatusForUser(user.user_id)
    if (contract.state === 'ended') throw contractEndedError(contract)
  }
  // A vendor driver signs in only while on an open booking (lib/vendor-access).
  if (user.role === 'driver') {
    if (!(await vendorMayUseApp(user.user_id, user.role))) throw noActiveAssignmentError()
    forgetVendorAccess(user.user_id)
  }

  const accessExpiresAt  = new Date(Date.now() + parseDuration(JWT_EXPIRES_IN as string))
  const refreshExpiresAt = new Date(Date.now() + parseDuration(JWT_REFRESH_EXPIRES as string))

  const accessToken = jwt.sign(
    // jti: every token unique, so two minted in the same second (a double-tapped
    // sign-in) can't collide on the unique token-hash index.
    { sub: user.user_id, role: user.role, email: user.email, type: 'access', jti: crypto.randomBytes(16).toString('hex') },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  )

  // The session id is chosen here so the refresh token can carry it (`sid`):
  // a retired token from a rotated session still names its session, which is
  // how reuse is recognised (see refreshAccessToken).
  const sessionId    = crypto.randomUUID()
  const refreshToken = signRefreshToken(user, sessionId, refreshExpiresAt)

  const accessTokenHash  = hashToken(accessToken)
  const refreshTokenHash = hashToken(refreshToken)

  await AuthModel.revokeAllUserSessions(user.user_id, 'signed_in_elsewhere')
  await AuthModel.createSession({
    id:                 sessionId,
    user_id:            user.user_id,
    token:              accessTokenHash,
    refresh_token:      refreshTokenHash,
    expires_at:         accessExpiresAt,
    refresh_expires_at: refreshExpiresAt,
    device_info:        deviceInfo,
  })

  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }
}

/**
 * Mint a session for a user who has already been authenticated by some other
 * means, and shape it into the response every login path returns.
 *
 * This exists so the passkey flow does not grow its own copy of the token
 * logic. createTokensAndSession is where the single-active-session invariant
 * lives (it revokes every prior session before creating one), where token
 * hashing with the pepper happens, and where active_sessions rows come from.
 * A second implementation would drift from all three silently.
 *
 * The caller is responsible for having actually verified the user. Nothing here
 * checks a credential.
 */
export async function issueVerifiedSession(
  user: {
    user_id: string
    email: string
    first_name: string | null
    last_name: string | null
    role: UserRole
    status: string
    must_change_password?: boolean
  },
  deviceInfo?: string,
): Promise<AuthResponse> {
  const tokens = await createTokensAndSession(user, deviceInfo)
  // A passkey sign-in: any reset request left in the queue is done with.
  void closeResetRequestsFor(user.user_id, 'signed_in')
  return buildAuthResponse(
    user,
    tokens.accessToken,
    tokens.refreshToken,
    tokens.accessExpiresAt,
    tokens.refreshExpiresAt,
  )
}

/**
 * Asked before sign-in, so it must not say whether the email has an account or
 * what kind. It used to return the role, which turned it into "is this the IT
 * Administrator's address?" for anyone (security review 2026-11-19, F-03), the
 * very question requestItAdminOtp takes care never to answer. The sign-in
 * screens now offer every path to everyone instead.
 *
 * The lock state stays: the screen needs it for the countdown and the
 * permanent-lock panel; a stranger can only see it on an account that is
 * locked right now.
 */
/**
 * Whether an address has an account, for the sign-in email step (user
 * 2026-12-07). An archived account is a deleted one (archive + ban), so it
 * counts as no account. Deactivated, inactive and locked accounts do count:
 * the next step explains them, and only to someone who knows the password.
 */
export async function isEmailRegistered(email: string): Promise<boolean> {
  const user = await AuthModel.findUserByEmail(email.trim().toLowerCase())
  return !!user && user.status !== 'archived'
}

export async function getAuthStatus(email: string): Promise<AuthStatusResponse> {
  const normalizedEmail = email.trim().toLowerCase()
  const user = await AuthModel.findUserByEmail(normalizedEmail)

  if (!user) {
    return { locked: false }
  }

  // Set by lockAfterFailures on the 3rd lock; undone by a password reset.
  if (user.status === 'permanently_locked') {
    return { locked: true, permanent: true }
  }

  // Seconds are counted here, on the server's clock, and capped at one lock's
  // length: the screen counts them down without reading the device clock.
  const lockedUntil = user.locked_until ? new Date(user.locked_until) : null
  const lockedMs    = lockedUntil ? lockedUntil.getTime() - Date.now() : 0
  if (lockedUntil && lockedMs > 0) {
    return {
      locked:         true,
      locked_until:   lockedUntil.toISOString(),
      locked_seconds: Math.min(ACCOUNT_LOCK_MINS * 60, Math.ceil(lockedMs / 1000)),
    }
  }

  return { locked: false }
}

export async function requestOtp(
  input: RequestOtpInput
): Promise<void> {
  const email = input.email.trim().toLowerCase()

  const user = await AuthModel.findUserByEmail(email)
  if (!user || user.status !== 'active') {
    await AuthModel.createLoginHistory({
      email,
      attempt_status: user?.status === 'permanently_locked'
        ? 'failed_permanently_locked'
        : 'failed_inactive',
      failure_reason: !user ? 'User not found' : `Account status: ${user.status}`,
    })
    return
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await AuthModel.createLoginHistory({
      user_id: user.user_id,
      email,
      attempt_status: 'failed_locked',
      failure_reason: `Account locked until ${user.locked_until}`,
    })
    return
  }

  const latestOtp = await AuthModel.findLatestOtp(user.user_id)
  if (latestOtp) {
    const secondsSinceLast = (Date.now() - new Date(latestOtp.created_at).getTime()) / 1000
    if (secondsSinceLast < OTP_COOLDOWN_SECS) {
      const retryAfter = Math.ceil(OTP_COOLDOWN_SECS - secondsSinceLast)
      const err = new Error(`Please wait ${retryAfter} second${retryAfter !== 1 ? 's' : ''} before requesting another code.`)
      ;(err as any).code       = 'OTP_COOLDOWN'
      ;(err as any).retryAfter = retryAfter
      throw err
    }
  }

  const since = new Date(Date.now() - OTP_WINDOW_MINS * 60 * 1000)
  const recentCount = await AuthModel.getOtpAttemptsSince(user.user_id, since)
  if (recentCount >= OTP_RATE_LIMIT) {
    console.warn(`OTP_RATE_LIMIT exceeded for user ${user.user_id}`)
    return
  }

  const plainOtp  = generateOtp()
  const hashedOtp = await hashOtp(plainOtp)
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINS * 60 * 1000)

  await AuthModel.createOtp(user.user_id, email, hashedOtp, expiresAt)

  try {
    await sendOtpEmail(email, plainOtp, user.first_name)
    console.log(`OTP sent successfully to ${email} for user ${user.user_id}`)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    console.error(`OTP_EMAIL_SEND_FAILED for user ${user.user_id}:`, errorMsg)
    throw err
  }
}

export async function verifyOtp(
  input: VerifyOtpInput,
  userAgent?: string
): Promise<AuthResponse> {
  const email     = input.email.trim().toLowerCase()
  const cleanCode = input.code.trim().slice(0, 6)

  const user = await AuthModel.findUserByEmail(email)

  if (!user) {
    await AuthModel.createLoginHistory({
      email,
      device_info: input.device_info,
      user_agent: userAgent,
      attempt_status: 'failed_inactive',
      failure_reason: 'User not found',
    })
    throw new Error(WRONG_CODE_MESSAGE)
  }

  if (user.status === 'permanently_locked') {
    await AuthModel.createLoginHistory({
      user_id: user.user_id,
      email,
      device_info: input.device_info,
      user_agent: userAgent,
      attempt_status: 'failed_permanently_locked',
      failure_reason: 'Account permanently locked',
    })
    throw new Error('Account permanently locked. Request a password reset to regain access.')
  }

  if (user.status !== 'active') {
    await AuthModel.createLoginHistory({
      email,
      device_info: input.device_info,
      user_agent: userAgent,
      attempt_status: 'failed_inactive',
      failure_reason: `Account status: ${user.status}`,
    })
    throw new Error(WRONG_CODE_MESSAGE)
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const minutesLeft = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000)
    await AuthModel.createLoginHistory({
      user_id: user.user_id,
      email,
      device_info: input.device_info,
      user_agent: userAgent,
      attempt_status: 'failed_locked',
      failure_reason: `Account locked for ${minutesLeft} more minutes`,
    })
    throw new Error(`Account temporarily locked. Please try again in ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`)
  }

  const currentFailedAttempts = user.failed_login_attempts ?? 0
  if (currentFailedAttempts >= MAX_OTP_ATTEMPTS) {
    await AuthModel.markOtpUsed((await AuthModel.findLatestOtp(user.user_id))?.id ?? '')
    await lockAfterFailures(user, email, { device_info: input.device_info, user_agent: userAgent }, 'code')
  }

  const latestOtp = await AuthModel.findLatestOtp(user.user_id)
  if (!latestOtp) {
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_otp',
      failure_reason: 'No valid OTP found',
    })
    throw new Error(WRONG_CODE_MESSAGE)
  }

  const isValidOtp = await verifyOtpHash(cleanCode, latestOtp.code_hash!)

  if (!isValidOtp) {
    await AuthModel.incrementOtpAttempts(latestOtp.id)
    const newFailedCount = await AuthModel.incrementFailedLoginAttempts(user.user_id)
    const remainingAttempts = MAX_OTP_ATTEMPTS - newFailedCount

    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_otp',
      failure_reason: `Wrong OTP (${remainingAttempts} attempts left)`,
    })

    if (remainingAttempts > 0) {
      throw new Error(WRONG_CODE_MESSAGE)
    }

    await AuthModel.markOtpUsed(latestOtp.id)
    await lockAfterFailures(user, email, { device_info: input.device_info, user_agent: userAgent }, 'code')
  }

  await Promise.all([
    AuthModel.markOtpUsed(latestOtp.id),
    AuthModel.resetFailedAttempts(user.user_id),
    // The emailed code is what an IT Administrator reset was waiting for.
    ...(user.reset_code_required ? [AuthModel.clearResetCodeRequired(user.user_id)] : []),
  ])

  const requestedPlatform = (input.platform ?? 'web') as Platform
  if (!isRoleAllowedOnPlatform(user.role, requestedPlatform)) {
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_inactive',
      failure_reason: `Role '${user.role}' is not permitted on platform '${requestedPlatform}'`,
    })
    throw new Error(
      requestedPlatform === 'mobile'
        ? 'Mobile access is not available for your account type.'
        : 'Web access is not available for your account type.'
    )
  }

  const deviceFingerprint = userAgent
    ? generateDeviceFingerprint(userAgent)
    : undefined

  const [{ accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }] = await Promise.all([
    createTokensAndSession(user, input.device_info),
    deviceFingerprint && AuthModel.upsertTrustedDevice({
      user_id:            user.user_id,
      device_fingerprint: deviceFingerprint,
      device_name:        input.device_info || 'Unknown Device',
      trust_score:        100,
      is_trusted:         true,
    }),
  ])

  // Only once the session exists, so a sign-in that failed never reads as one.
  await Promise.all([
    AuthModel.updateLastLogin(user.user_id),
    AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'success',
    }),
  ])
  // Back in: any reset request they left in the queue is done with.
  void closeResetRequestsFor(user.user_id, 'signed_in')

  // login_history above is the detailed record, but nothing surfaces it in
  // either log UI — and passkey sign-ins were already writing to the audit
  // trail, so password sign-ins were the only ones invisible there.
  logEvent({
    user_id:     user.user_id,
    log_type:    'auth',
    action:      'login_succeeded',
    description: `Password sign-in for ${email} (${requestedPlatform})`,
  })

  return buildAuthResponse(user, accessToken, refreshToken, accessExpiresAt, refreshExpiresAt)
}

/** Plain-language reason a non-active account can't sign in. */
function inactiveAccountMessage(status: string): string {
  if (status === 'archived')    return 'This account has been archived. Contact your administrator if you need access again.'
  if (status === 'deactivated') return 'This account has been deactivated. Contact your administrator to have it reactivated.'
  return 'This account is inactive. Contact your administrator.'
}

/** Supabase refuses a banned (archived/deactivated) login only after the password checks out. */
function isBannedError(err: { message?: string; code?: string }): boolean {
  return err.code === 'user_banned' || /banned/i.test(err.message ?? '')
}

/**
 * Whether `password` is this account's password, without signing anyone in:
 * a Supabase session it happens to open is ended straight away.
 */
export async function passwordMatches(email: string, password: string): Promise<boolean> {
  const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password })
  if (data?.session) await supabase.auth.admin.signOut(data.session.access_token).catch(() => {})
  return !error || isBannedError(error)
}

export async function loginWithPassword(
  input: { email: string; password: string; device_info?: string; platform?: string },
  userAgent?: string,
): Promise<AuthResponse> {
  const email = input.email.trim().toLowerCase()

  const user = await AuthModel.findUserByEmail(email)

  if (!user) {
    throw new Error(WRONG_PASSWORD_MESSAGE)
  }

  if (user.status === 'permanently_locked') {
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_permanently_locked',
      failure_reason: 'Account permanently locked',
    })
    throw new Error('Account permanently locked. Request a password reset to regain access.')
  }

  if (user.status !== 'active') {
    await AuthModel.createLoginHistory({
      email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_inactive',
      failure_reason: `Account status: ${user.status}`,
    })
    // Say why only to someone who knows the password; anyone else gets the
    // same answer as a wrong password, so this can't be used to probe accounts.
    if (await passwordMatches(email, input.password)) throw new Error(inactiveAccountMessage(user.status))
    throw new Error(WRONG_PASSWORD_MESSAGE)
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const minutesLeft = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000)
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_locked',
      failure_reason: `Account locked for ${minutesLeft} more minutes`,
    })
    throw new Error(`Account temporarily locked. Please try again in ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`)
  }

  const { data: authData, error: authError } = await supabaseAnon.auth.signInWithPassword({
    email,
    password: input.password,
  })
  // Only the password check is wanted; our own tokens are the session. End the
  // Supabase one it opened (as passwordMatches does) without waiting on it.
  if (authData?.session) void supabase.auth.admin.signOut(authData.session.access_token).catch(() => {})

  // Supabase's own "User is banned": the profile says active but the login is
  // still locked (an archive or deactivation whose undo didn't reach Supabase).
  // The password was right, so this is not a failed attempt.
  if (authError && isBannedError(authError)) {
    throw new Error(inactiveAccountMessage('deactivated'))
  }

  if (authError) {
    const newFailedCount    = await AuthModel.incrementFailedLoginAttempts(user.user_id)
    const remainingAttempts = MAX_OTP_ATTEMPTS - newFailedCount

    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_otp',
      failure_reason: `Wrong password (${remainingAttempts} attempts left)`,
    })

    // Failure diagnostics, not a business record: the Company Admin does not
    // need every fat-fingered password, the IT Admin needs the pattern.
    logSystem({
      log_level:  'warn',
      event_type: 'auth_event',
      source:     'auth.service',
      message:    `Failed password login for ${email}`,
      metadata:   { failed_count: newFailedCount, remaining_attempts: remainingAttempts },
    })

    if (remainingAttempts > 0) {
      throw new Error(WRONG_PASSWORD_MESSAGE)
    }

    await lockAfterFailures(user, email, { device_info: input.device_info, user_agent: userAgent }, 'password')
  }

  // The right password resets the counter whatever happens next; every path
  // below awaits this before it returns or throws.
  const attemptsReset = AuthModel.resetFailedAttempts(user.user_id)

  // A generated password is only good for 7 days (the DB trigger stamps
  // temp_password_expires_at). Checked after the password is confirmed, so the
  // message only reaches someone who knows it. A reset clears the flag and the
  // stamp; the emailed-code sign-in never used this password, so it still works.
  if (
    user.must_change_password &&
    user.temp_password_expires_at &&
    new Date(user.temp_password_expires_at) <= new Date()
  ) {
    await Promise.all([
      attemptsReset,
      AuthModel.createLoginHistory({
        user_id: user.user_id, email,
        device_info: input.device_info, user_agent: userAgent,
        attempt_status: 'failed_inactive',
        failure_reason: 'Temporary password expired',
      }),
    ])
    throw new Error('Your temporary password has expired. Request a password reset from the sign-in screen.')
  }

  const requestedPlatform = (input.platform ?? 'web') as Platform
  if (!isRoleAllowedOnPlatform(user.role, requestedPlatform)) {
    await attemptsReset
    throw new Error(
      requestedPlatform === 'mobile'
        ? 'Mobile access is not available for your account type.'
        : 'Web access is not available for your account type.'
    )
  }

  // After an IT Administrator reset, the temporary password alone does not open
  // a session: the code emailed to the account's own address is needed too
  // (account-security.service.ts; Microsoft 365 keeps MFA after an admin reset).
  // The password came by phone or in person, the code by email, so a caller who
  // tricked the help desk, or the IT Administrator, cannot use it alone.
  if (user.reset_code_required) {
    await attemptsReset
    try {
      await requestOtp({ email })
    } catch (err) {
      // A code sent less than a minute ago is still good; anything else is real.
      if ((err as { code?: string })?.code !== 'OTP_COOLDOWN') throw err
    }
    await AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'failed_otp',
      failure_reason: 'Emailed code required after an IT Administrator password reset',
    })
    throw Object.assign(
      new Error(`For your security, we emailed a 6-digit code to ${email}. Enter it to finish signing in.`),
      { code: 'EMAIL_CODE_REQUIRED' },
    )
  }

  const [{ accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }] = await Promise.all([
    createTokensAndSession(user, input.device_info),
    attemptsReset,
  ])

  // Only once the session exists, so a sign-in that failed never reads as one.
  await Promise.all([
    AuthModel.updateLastLogin(user.user_id),
    AuthModel.createLoginHistory({
      user_id: user.user_id, email,
      device_info: input.device_info, user_agent: userAgent,
      attempt_status: 'success',
    }),
  ])
  // Back in: any reset request they left in the queue is done with.
  void closeResetRequestsFor(user.user_id, 'signed_in')

  return buildAuthResponse(user, accessToken, refreshToken, accessExpiresAt, refreshExpiresAt)
}

/**
 * A refresh refusal that means the session is really over (bad, expired or
 * revoked token, inactive user). Only these may sign the browser out; anything
 * else thrown from a refresh (a database or network hiccup) is temporary and
 * must leave the session alone.
 */
function sessionInvalid(message: string, code?: string): Error {
  return Object.assign(new Error(message), { sessionInvalid: true, ...(code && { code }) })
}

export function isSessionInvalidError(err: unknown): boolean {
  return !!(err as { sessionInvalid?: boolean } | null)?.sessionInvalid
}

export async function refreshAccessToken(
  refreshToken: string,
  opts: { rotate?: boolean } = {},
): Promise<{
  accessToken: string
  accessExpiresAt: string
  /** Only when rotated: the token that replaces the one sent. */
  refreshToken?: string
  refreshExpiresAt?: string
}> {
  let payload: any
  try {
    payload = jwt.verify(refreshToken, JWT_REFRESH_SECRET)
  } catch {
    throw sessionInvalid('Invalid or expired refresh token')
  }

  if (payload.type !== 'refresh') throw sessionInvalid('Invalid token type')

  const refreshTokenHash = hashToken(refreshToken)
  // refresh_expires_at is typed Date on UserSession but arrives as an ISO string.
  let session: { id: string; refresh_expires_at?: string | Date | null } | null =
    await AuthModel.findActiveSessionByRefreshToken(refreshTokenHash)
  // Set when the reply must carry the refresh token already handed out for
  // this same retired token (inside the grace period), not a fresh rotation.
  let replayed: string | null = null
  // The session this token names (`sid`, on tokens issued since rotation), so
  // a retired token, whose hash is no longer on the row, can be traced to it.
  // Only read when the token isn't the current one (the normal refresh skips it).
  const sidRow = !session && typeof payload.sid === 'string'
    ? await AuthModel.findSessionForRotation(payload.sid)
        .then((r) => (r && r.user_id === payload.sub ? r : null))
        .catch(() => null)
    : null

  if (!session && sidRow && rowIsLive(sidRow)) {
    replayed = graceReplay(sidRow, refreshTokenHash)
    if (replayed) {
      session = sidRow
    } else if (!rotationEnabled()) {
      // Rotation is off: an older token of this same live session is not
      // treated as stolen. Phones already holding a rotated token, or an app
      // build that restores its sign-in token on start, would otherwise be
      // signed out. The token sent becomes the session's one token again, as
      // before rotation existed.
      await AuthModel.reanchorRefreshToken(sidRow.id, refreshTokenHash)
      session = sidRow
    } else {
      // A retired token on a live session, past the grace period: two parties
      // hold this session's tokens. End every session of the account; the
      // real user signs in again, whoever copied it cannot.
      await AuthModel.revokeAllUserSessions(sidRow.user_id, 'refresh_reuse').catch(() => {})
      void reportRefreshReuse(sidRow.user_id, sidRow.id)
      throw sessionInvalid(REUSE_MESSAGE, 'SESSION_REUSED')
    }
  }

  if (!session) {
    // Superseded by a sign-in on another device: an expected outcome of the
    // one-session rule, not a replay, so no alarm — just a code the client can
    // turn into the right page.
    const reason = sidRow?.revoked_reason
      ?? await AuthModel.findSessionRevokedReason('refresh_token', refreshTokenHash).catch(() => null)
    if (reason === 'signed_in_elsewhere') {
      throw sessionInvalid('Your account was signed in on another device.', 'SESSION_REPLACED')
    }
    // Ended by deactivating or archiving the account: expected, not a replay.
    if (reason === 'deactivated') {
      throw sessionInvalid('Your account is no longer active. Please contact your Administrator.', 'ACCOUNT_INACTIVE')
    }
    // Ended because the vendor driver's last booking closed (lib/vendor-access).
    if (reason === 'credentials_revoked') throw sessionInvalid(NO_ACTIVE_ASSIGNMENT_MESSAGE, NO_ACTIVE_ASSIGNMENT)
    // Already ended for reuse: the same answer again, without a second alarm.
    if (reason === 'refresh_reuse') throw sessionInvalid(REUSE_MESSAGE, 'SESSION_REUSED')
    if (reason) throw sessionInvalid('Session expired or revoked')

    // A structurally valid refresh token with no live session and no recorded
    // reason: already rotated or revoked — replay, not a routine expiry.
    logSystem({
      log_level:  'critical',
      event_type: 'auth_event',
      source:     'auth.service',
      message:    'Refresh token presented for a revoked or rotated session',
      metadata:   { subject: payload?.sub ?? null },
    })
    throw sessionInvalid('Session expired or revoked')
  }

  const user = await AuthModel.findUserById(payload.sub)
  if (!user) throw sessionInvalid('User not found or inactive')
  if (user.status !== 'active') {
    throw sessionInvalid('Your account is no longer active. Please contact your Administrator.', 'ACCOUNT_INACTIVE')
  }
  // A signed-in client whose access closed (contract ended 8+ days ago) is
  // signed out at the next refresh, so within one access-token lifetime.
  if (user.role === 'client') {
    const contract = await contractStatusForUser(user.user_id)
    if (contract.state === 'ended') {
      await AuthModel.revokeAllUserSessions(user.user_id, 'logout').catch(() => {})
      throw sessionInvalid(contractEndedError(contract).message, 'CONTRACT_ENDED')
    }
  }
  // A vendor driver whose last open booking closed is signed out here too.
  if (!(await vendorMayUseApp(user.user_id, user.role))) {
    await AuthModel.revokeAllUserSessions(user.user_id, 'credentials_revoked').catch(() => {})
    throw sessionInvalid(NO_ACTIVE_ASSIGNMENT_MESSAGE, NO_ACTIVE_ASSIGNMENT)
  }

  // Rotate, or hand back the rotation already made for this same token.
  let nextRefresh: string | null = replayed
  const sessionEnd = session.refresh_expires_at ? new Date(session.refresh_expires_at) : null
  if (!nextRefresh && opts.rotate && rotationEnabled() && sessionEnd && sessionEnd.getTime() > Date.now()) {
    const candidate = signRefreshToken(user, session.id, sessionEnd)
    const won = await AuthModel.rotateRefreshToken(
      session.id, refreshTokenHash, hashToken(candidate), sealRotated(candidate),
    )
    if (won) {
      nextRefresh = candidate
    } else {
      // Another refresh of this same token got there first (two tabs, a
      // retry). Answer with its result, as the grace period would.
      const row = await AuthModel.findSessionForRotation(session.id)
      nextRefresh = row && rowIsLive(row) ? graceReplay(row, refreshTokenHash) : null
      if (!nextRefresh) throw sessionInvalid('Session expired or revoked')
    }
  }

  const accessExpiresAt = new Date(Date.now() + parseDuration(JWT_EXPIRES_IN as string))
  const accessToken = jwt.sign(
    // jti: every token unique, so two minted in the same second (a double-tapped
    // sign-in) can't collide on the unique token-hash index.
    { sub: user.user_id, role: user.role, email: user.email, type: 'access', jti: crypto.randomBytes(16).toString('hex') },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  )

  const accessTokenHash = hashToken(accessToken)
  await AuthModel.updateSessionAccessToken(session.id, accessTokenHash, accessExpiresAt)
  await AuthModel.refreshSessionLastSeen(session.id)

  return {
    accessToken,
    accessExpiresAt: accessExpiresAt.toISOString(),
    ...(nextRefresh && sessionEnd
      ? { refreshToken: nextRefresh, refreshExpiresAt: sessionEnd.toISOString() }
      : {}),
  }
}

const REUSE_MESSAGE =
  'For your security you were signed out: your sign-in was used from somewhere else. Please sign in again.'

/**
 * A retired refresh token came back after the grace period: System Logs
 * (critical) and the IT Administrator's bell. Best effort; the caller has
 * already ended the sessions.
 */
async function reportRefreshReuse(userId: string, sessionId: string): Promise<void> {
  try {
    const account = await AuthModel.findUserById(userId)
    logSystem({
      log_level:  'critical',
      event_type: 'auth_event',
      source:     'auth.service',
      user_id:    null,
      message:    `Sign-in token reused for ${account?.email ?? userId}: every session of the account was ended`,
      metadata:   { action: 'refresh_token_reused', subject: userId, session: sessionId },
    })
    if (account) await notifySessionReuse(account)
  } catch (err) {
    console.error('REFRESH REUSE REPORT FAILED:', err)
  }
}

export async function logout(tokenHash: string): Promise<void> {
  await AuthModel.revokeSession(tokenHash)
  // user_id comes from the ambient request context — logout runs while the
  // caller is still authenticated.
  logEvent({ log_type: 'auth', action: 'logout', description: 'Session ended' })
}

export async function logoutAll(userId: string): Promise<void> {
  await AuthModel.revokeAllUserSessions(userId, 'logout_all')
  logEvent({
    user_id:     userId,
    log_type:    'auth',
    action:      'all_sessions_revoked',
    description: 'All sessions revoked for this account',
  })
}

export async function getMe(userId: string) {
  const user = await AuthModel.findUserById(userId)
  if (!user) throw new Error('User not found')

  switch (user.role) {
    case 'driver': {
      const data = await AuthModel.findUserWithDriver(userId)
      if (!data) throw new Error('User not found')
      return { ...data, driver_id: data.drivers?.driver_id ?? null }
    }
    case 'client': {
      // The contract status drives the "contract ended" banner and the closed
      // Book buttons in the client portal.
      const [data, contract] = await Promise.all([
        AuthModel.findUserWithClient(userId),
        contractStatusForUser(userId),
      ])
      return data ? { ...data, contract } : data
    }
    default: {
      // Attach per-module permissions so the web app can gate UI for managed staff.
      if (isManagedRole(user.role)) {
        const module_permissions = await getSessionPermissions(userId)
        return { ...user, module_permissions }
      }
      return user
    }
  }
}

function parseDuration(d: string): number {
  const match = d.match(/^(\d+)([smhd])$/)
  if (!match) return 15 * 60 * 1000
  const value = parseInt(match[1])
  switch (match[2]) {
    case 's': return value * 1000
    case 'm': return value * 60 * 1000
    case 'h': return value * 60 * 60 * 1000
    case 'd': return value * 24 * 60 * 60 * 1000
    default:  return 15 * 60 * 1000
  }
}