import { broadcast } from '../../lib/realtime.js'
import { supabase } from '../../lib/supabase.js'
import {
  OtpCode,
  UserSession,
  AuthUser,
  LoginHistory,
  TrustedDevice,
} from '../../types/auth.types.js'

export async function findUserByEmail(email: string): Promise<AuthUser | null> {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, last_name, role, status, locked_until, failed_login_attempts, lockup_count, must_change_password, must_change_reason, temp_password_expires_at, reset_code_required')
    .eq('email', email)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

/** The emailed code owed after an IT Administrator reset has been given. */
export async function clearResetCodeRequired(userId: string): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({ reset_code_required: false })
    .eq('user_id', userId)
  if (error) throw error
}

export async function clearMustChangePassword(userId: string): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({ must_change_password: false, must_change_reason: null })
    .eq('user_id', userId)
  if (error) throw error
}

export async function incrementLockupCount(userId: string): Promise<number> {
  const { data, error } = await supabase.rpc('increment_lockup_count', { p_user_id: userId })
  if (error) throw error
  return data as number
}

export async function incrementFailedLoginAttempts(userId: string): Promise<number> {
  const { data, error } = await supabase.rpc('increment_failed_login_attempts', { p_user_id: userId })
  if (error) throw error
  return data as number
}

export async function permanentlyLockUser(userId: string): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({
      status: 'permanently_locked',
      locked_until: null,
      failed_login_attempts: 0,
    })
    .eq('user_id', userId)

  if (error) throw error
}

export async function findUserById(userId: string): Promise<AuthUser | null> {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, last_name, role, status, must_change_password, must_change_reason')
    .eq('user_id', userId)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

export async function lockUserAccount(userId: string, lockUntil: Date): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({
      locked_until: lockUntil.toISOString(),
      failed_login_attempts: 0
    })
    .eq('user_id', userId)

  if (error) throw error
}

export async function resetFailedAttempts(userId: string): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({
      failed_login_attempts: 0,
      locked_until: null,
      lockup_count: 0,
    })
    .eq('user_id', userId)

  if (error) throw error
}

export async function updateLastLogin(userId: string): Promise<void> {
  const { error } = await supabase
    .from('users')
    .update({
      last_login_at: new Date().toISOString(),
    })
    .eq('user_id', userId)

  if (error) throw error
}

// OTP

export async function createOtp(
  userId: string,
  email: string,
  codeHash: string,
  expiresAt?: Date
): Promise<void> {
  await supabase
    .from('otp_codes')
    .update({ used: true })
    .eq('user_id', userId)
    .eq('used', false)

  const otpExpiry = expiresAt ?? new Date(Date.now() + 5 * 60 * 1000)

  const { error } = await supabase
    .from('otp_codes')
    .insert({
      user_id: userId,
      email,
      code_hash: codeHash,
      expires_at: otpExpiry.toISOString(),
      attempts: 0,
    })

  if (error) throw error
}

export async function findValidOtp(
  userId: string,
  code: string
): Promise<OtpCode | null> {
  return findLatestOtp(userId)
}

// Returns the latest OTP that is still valid (unused + not expired).
// Used for verification and resend invalidation.
export async function findLatestOtp(userId: string): Promise<OtpCode | null> {
  const { data, error } = await supabase
    .from('otp_codes')
    .select('*')
    .eq('user_id', userId)
    .eq('used', false)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

// Returns the most recently created OTP regardless of used/expired status.
// Used exclusively for cooldown enforcement so that a used or expired OTP
// still proves an email was sent recently and the cooldown window applies.
export async function findMostRecentOtp(userId: string): Promise<OtpCode | null> {
  const { data, error } = await supabase
    .from('otp_codes')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

export async function incrementOtpAttempts(otpId: string): Promise<number> {
  const { data, error } = await supabase.rpc('increment_otp_attempts', { otp_id: otpId })
  if (error) throw error
  return data as number
}

export async function markOtpUsed(otpId: string): Promise<void> {
  const { error } = await supabase
    .from('otp_codes')
    .update({ used: true })
    .eq('id', otpId)

  if (error) throw error
}

export async function getOtpAttemptsSince(
  userId: string,
  since: Date
): Promise<number> {
  const { count, error } = await supabase
    .from('otp_codes')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('created_at', since.toISOString())

  if (error) throw error
  return count ?? 0
}

// SESSIONS

/**
 * Expire every session a user has.
 *
 * There used to be a `.gt('refresh_expires_at', now)` filter here, on the
 * assumption that a session whose refresh had lapsed was already dead. It is
 * not: `findActiveSession` authenticates on `expires_at` alone, and
 * `refreshAccessToken` extends `expires_at` without touching
 * `refresh_expires_at`. A refresh in the last quarter-hour of the 7-day window
 * therefore leaves a session that still authenticates but no longer matched the
 * filter — so it survived logout-all, survived the revoke-others on login, and
 * survived a password reset, which is precisely when the point is to cut off
 * whoever caused the lockout.
 *
 * No filter now: every row for the user is expired. Rewriting rows that were
 * already dead costs nothing and cannot leave one behind.
 */
export type SessionRevokedReason =
  | 'signed_in_elsewhere'
  | 'logout'
  | 'logout_all'
  | 'password_reset'
  | 'deactivated'
  | 'credentials_revoked'
  | 'refresh_reuse'

export async function revokeAllUserSessions(
  userId: string,
  reason: SessionRevokedReason,
): Promise<void> {
  const now = new Date().toISOString()
  // Independent updates, so they run together: this sits on the sign-in path.
  const [{ error }, { error: reasonError }] = await Promise.all([
    supabase
      .from('active_sessions')
      .update({ expires_at: now, refresh_expires_at: now })
      .eq('user_id', userId),
    // Stamp the reason only on rows that do not already carry one, so a device
    // that was pushed out by a sign-in elsewhere keeps being told that, rather
    // than whatever revoked the account's sessions after it.
    supabase
      .from('active_sessions')
      .update({ revoked_reason: reason })
      .eq('user_id', userId)
      .is('revoked_reason', null),
  ])

  if (error) throw error
  if (reasonError) throw reasonError

  // Tell the user's open browsers and devices right away, so a session pushed
  // out (signed in elsewhere, deactivated, ...) signs out without waiting for
  // its next request. The signal carries no authority: each client re-checks
  // its own session with the server, so the session that just signed in, which
  // hears this too, stays put. Best effort.
  void broadcast(`session:user:${userId}`, 'session_revoked', { reason }).catch(() => {})
}

/**
 * Why a session that no longer authenticates was ended, looked up by the hash
 * of either its access or its refresh token. Only called on the refusal path,
 * so a valid request never pays for it.
 */
export async function findSessionRevokedReason(
  column: 'token' | 'refresh_token',
  tokenHash: string,
): Promise<SessionRevokedReason | null> {
  const { data, error } = await supabase
    .from('active_sessions')
    .select('revoked_reason')
    .eq(column, tokenHash)
    .maybeSingle()

  if (error) throw error
  return (data?.revoked_reason as SessionRevokedReason | null) ?? null
}

export async function createSession(params: {
  /** Chosen by the caller so the refresh token can name its session (`sid`). */
  id?: string
  user_id: string
  token: string
  refresh_token?: string
  expires_at: Date
  refresh_expires_at?: Date
  device_info?: string
}): Promise<UserSession> {
  const { data, error } = await supabase
    .from('active_sessions')
    .insert({
      ...(params.id ? { id: params.id } : {}),
      user_id: params.user_id,
      token: params.token,
      refresh_token: params.refresh_token,
      expires_at: params.expires_at.toISOString(),
      refresh_expires_at: params.refresh_expires_at?.toISOString(),
      device_info: params.device_info ?? null,
    })
    .select()
    .single()

  if (error) throw error
  return data
}

/**
 * Resolve a live session AND its owner's current entitlement in one query.
 *
 * The join is why deactivating a user takes effect immediately. Previously this
 * matched on the token hash and expires_at alone, so a deactivated account kept
 * working until its access token ran out — up to 15 minutes of full access
 * after an admin had revoked it, because nothing in the request path ever
 * re-read users.status.
 *
 * It costs no extra round trip: this query already ran on every authenticated
 * request, and active_sessions.user_id has a foreign key to users, so status
 * and role come back as an embed on the row we were fetching anyway.
 *
 * !inner so that a session whose user row has gone stops authenticating rather
 * than silently passing with no entitlement attached.
 */
export async function findActiveSession(tokenHash: string): Promise<UserSession | null> {
  const { data, error } = await supabase
    .from('active_sessions')
    .select('*, users!inner(status, role)')
    .eq('token', tokenHash)
    .gt('expires_at', new Date().toISOString())
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

export async function findActiveSessionByRefreshToken(
  refreshTokenHash: string
): Promise<UserSession | null> {
  const { data, error } = await supabase
    .from('active_sessions')
    .select('*')
    .eq('refresh_token', refreshTokenHash)
    .gt('refresh_expires_at', new Date().toISOString())
    .single()

  if (error && error.code !== 'PGRST116') throw error
  return data ?? null
}

/** The rotation state of one session, read by id (the refresh token's `sid`). */
export interface RotationRow {
  id:                        string
  user_id:                   string
  refresh_token:             string | null
  previous_refresh_token:    string | null
  refresh_rotated_at:        string | null
  rotated_refresh_token_enc: string | null
  refresh_expires_at:        string | null
  revoked_reason:            SessionRevokedReason | null
}

export async function findSessionForRotation(sessionId: string): Promise<RotationRow | null> {
  const { data, error } = await supabase
    .from('active_sessions')
    .select('id, user_id, refresh_token, previous_refresh_token, refresh_rotated_at, rotated_refresh_token_enc, refresh_expires_at, revoked_reason')
    .eq('id', sessionId)
    .maybeSingle()
  if (error) throw error
  return (data as RotationRow | null) ?? null
}

/**
 * Swap the session's refresh token for a new one, but only if `oldHash` is
 * still the current one. Two refreshes of the same token racing each other
 * (two tabs, a retry) both reach here; exactly one wins, and the loser finds
 * the winner's token in rotated_refresh_token_enc. True when this call won.
 */
export async function rotateRefreshToken(
  sessionId: string,
  oldHash: string,
  newHash: string,
  newTokenSealed: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('active_sessions')
    .update({
      refresh_token:             newHash,
      previous_refresh_token:    oldHash,
      refresh_rotated_at:        new Date().toISOString(),
      rotated_refresh_token_enc: newTokenSealed,
    })
    .eq('id', sessionId)
    .eq('refresh_token', oldHash)
    .gt('refresh_expires_at', new Date().toISOString())
    .select('id')
  if (error) throw error
  return (data?.length ?? 0) > 0
}

/**
 * Make `tokenHash` the session's refresh token again and forget the rotation
 * state. Used only while rotation is off, for an older token of a live session
 * (see refreshAccessToken).
 */
export async function reanchorRefreshToken(sessionId: string, tokenHash: string): Promise<void> {
  const { error } = await supabase
    .from('active_sessions')
    .update({
      refresh_token:             tokenHash,
      previous_refresh_token:    null,
      refresh_rotated_at:        null,
      rotated_refresh_token_enc: null,
    })
    .eq('id', sessionId)
    .gt('refresh_expires_at', new Date().toISOString())
  if (error) throw error
}

export async function updateSessionAccessToken(
  sessionId: string,
  newTokenHash: string,
  expiresAt: Date
): Promise<void> {
  const { error } = await supabase
    .from('active_sessions')
    .update({
      token: newTokenHash,
      expires_at: expiresAt.toISOString()
    })
    .eq('id', sessionId)

  if (error) throw error
}

export async function refreshSessionLastSeen(sessionId: string): Promise<void> {
  const { error } = await supabase
    .from('active_sessions')
    .update({ last_active_at: new Date().toISOString() })
    .eq('id', sessionId)

  if (error) throw error
}

export async function revokeSession(tokenHash: string): Promise<void> {
  const now = new Date().toISOString()
  const { error } = await supabase
    .from('active_sessions')
    .update({ expires_at: now, refresh_expires_at: now, revoked_reason: 'logout' })
    .eq('token', tokenHash)

  if (error) throw error
}

// LOGIN HISTORY - AUDIT TRAIL

export async function createLoginHistory(params: {
  user_id?: string
  email: string
  device_info?: string
  user_agent?: string
  attempt_status: 'success' | 'failed_otp' | 'failed_locked' | 'failed_inactive' | 'failed_permanently_locked'
  failure_reason?: string
}): Promise<void> {
  const { error } = await supabase
    .from('login_history')
    .insert({
      user_id: params.user_id,
      email: params.email,
      device_info: params.device_info,
      user_agent: params.user_agent,
      attempt_status: params.attempt_status,
      failure_reason: params.failure_reason,
    })

  if (error) throw error
}

export async function getLoginHistory(
  userId: string,
  limit: number = 20
): Promise<LoginHistory[]> {
  const { data, error } = await supabase
    .from('login_history')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error
  return data ?? []
}

// TRUSTED DEVICE FINGERPRINTING

export async function upsertTrustedDevice(params: {
  user_id: string
  device_fingerprint: string
  device_name?: string
  trust_score?: number
  is_trusted?: boolean
}): Promise<void> {
  const { error } = await supabase
    .from('trusted_devices')
    .upsert({
      user_id: params.user_id,
      device_fingerprint: params.device_fingerprint,
      device_name: params.device_name || 'Unknown Device',
      trust_score: params.trust_score ?? 50,
      is_trusted: params.is_trusted ?? false,
      last_used_at: new Date().toISOString(),
    }, {
      onConflict: 'user_id,device_fingerprint'
    })

  if (error) throw error
}

export async function getTrustedDevices(userId: string): Promise<TrustedDevice[]> {
  const { data, error } = await supabase
    .from('trusted_devices')
    .select('*')
    .eq('user_id', userId)
    .order('last_used_at', { ascending: false })

  if (error) throw error
  return data ?? []
}

export async function removeTrustedDevice(deviceId: string): Promise<void> {
  const { error } = await supabase
    .from('trusted_devices')
    .delete()
    .eq('id', deviceId)

  if (error) throw error
}

export async function findUserWithClient(userId: string): Promise<AuthUser | null> {
  const { data, error } = await supabase
    .from('users')
    .select(`
      user_id, email, first_name, last_name, role, status, must_change_password, must_change_reason,
      clients (client_id, company_name, billing_address)
    `)
    .eq('user_id', userId)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  if (!data) return null

  return {
    ...data,
    clients: Array.isArray(data.clients) ? data.clients[0] ?? null : data.clients,
  } as AuthUser
}

export async function findUserWithDriver(userId: string): Promise<AuthUser | null> {
  const { data, error } = await supabase
    .from('users')
    .select(`
      user_id, email, first_name, last_name, role, status, must_change_password, must_change_reason,
      drivers (driver_id, license_number, license_expiry, status, is_external)
    `)
    .eq('user_id', userId)
    .single()

  if (error && error.code !== 'PGRST116') throw error
  if (!data) return null

  return {
    ...data,
    drivers: Array.isArray(data.drivers) ? data.drivers[0] ?? null : data.drivers,
  } as AuthUser
}