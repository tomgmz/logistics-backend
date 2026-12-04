import { supabase } from '../../lib/supabase.js'
import { logEvent } from '../../lib/log-event.js'
import {
  formatManilaTimestamp,
  generateSecurePassword,
  sendPasswordResetAlertEmail,
  sendPasswordResetByItEmail,
  TEMP_PASSWORD_TTL_DAYS,
} from '../../lib/mailer.js'
import { revokeAllUserSessions } from '../../models/auth/auth.model.js'
import { closeResetRequestsFor } from '../auth/reset-request-cleanup.js'
import { activateUserWithUnban, type BanManagedUserRole } from './user-auth-status.service.js'
import type { IdentityVerification } from '../../schema/admin/account-security.schema.js'

const VERIFICATION_TEXT: Record<IdentityVerification, string> = {
  callback:  'identity confirmed by calling back the phone number on the account',
  in_person: 'identity confirmed in person with an ID',
}

// ---------------------------------------------------------------------------
// The IT Administrator's account security actions (2026-12-02, user decision).
//
// 1. Reset Password: a temporary password the IT Administrator sees ONCE and
//    hands over in person or by phone; the user must set their own at the next
//    sign-in. The user is emailed that it happened, never the password itself.
//    Industry pattern: Microsoft 365 / Entra and Google Workspace admin reset
//    ("auto-generate, shown once, require change at next sign-in").
//
// 2. Activate with a new password: for an account deactivated because its
//    password may be known to someone else (the separate investigation lock
//    was removed on 2026-12-04: only the IT Administrator can activate or
//    deactivate, so Deactivate with a reason does the same job).
// ---------------------------------------------------------------------------

/** Rule refusals the controller answers with 409 (404 for NOT_FOUND). */
export type AccountSecurityCode =
  | 'NOT_FOUND'
  | 'SELF_ACTION'
  | 'ACCOUNT_INACTIVE'
  | 'ARCHIVED'
  | 'CHANGED_MEANWHILE'

export class AccountSecurityError extends Error {
  constructor(message: string, readonly code: AccountSecurityCode) {
    super(message)
  }
}

/** Statuses that can still sign in (or will after an unlock), so a reset makes sense. */
const RESETTABLE_STATUSES = ['active', 'permanently_locked']

interface TargetRow {
  user_id:    string
  email:      string
  first_name: string | null
  last_name:  string | null
  role:       string
  status:     string
}

const TARGET_COLUMNS = 'user_id, email, first_name, last_name, role, status'

function fullName(t: Pick<TargetRow, 'first_name' | 'last_name'>): string | null {
  return [t.first_name, t.last_name].filter(Boolean).join(' ') || null
}

async function loadTarget(userId: string, actorId: string): Promise<TargetRow> {
  // Your own account goes through Profile (reset link / change password), so an
  // IT Administrator cannot lock themselves out or mint their own password here.
  if (userId === actorId) {
    throw new AccountSecurityError('Use your own Profile to change your password.', 'SELF_ACTION')
  }
  const { data, error } = await supabase
    .from('users')
    .select(TARGET_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new AccountSecurityError('Account not found.', 'NOT_FOUND')
  return data as TargetRow
}

async function actorLabel(actorId: string): Promise<string> {
  const { data } = await supabase
    .from('users')
    .select('email, first_name, last_name')
    .eq('user_id', actorId)
    .maybeSingle()
  if (!data) return 'IT Administrator'
  return `${fullName(data) ?? data.email} (IT Administrator)`
}

export interface TemporaryPassword {
  password:   string
  expires_at: string
}

/**
 * Give the account a new temporary password and return it, once, to the IT
 * Administrator. Only its holder ever sees it after this response: it is not
 * stored (Supabase keeps the hash), logged or emailed.
 */
export async function resetPasswordByItAdmin(
  userId:       string,
  actorId:      string,
  verification: IdentityVerification,
): Promise<TemporaryPassword> {
  const target = await loadTarget(userId, actorId)

  if (!RESETTABLE_STATUSES.includes(target.status)) {
    throw new AccountSecurityError(
      target.status === 'archived'
        ? 'This account is archived. Restore it before resetting its password.'
        : 'This account is deactivated. Activate it before resetting its password.',
      'ACCOUNT_INACTIVE',
    )
  }

  const password  = generateSecurePassword()
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString()

  // The login first: if it fails nothing has changed. The profile row next, so
  // the person is forced to set their own password and any lockout is lifted
  // (the IT Administrator resetting it is the point of the reset).
  const { error: authError } = await supabase.auth.admin.updateUserById(userId, { password })
  if (authError) throw new Error(`Could not set the new password: ${authError.message}`)

  const { data: updated, error: rowError } = await supabase
    .from('users')
    .update({
      must_change_password:     true,
      must_change_reason:       'it_reset',
      temp_password_expires_at: expiresAt,
      // The temporary password alone does not sign in: the emailed code is needed too.
      reset_code_required:      true,
      status:                   'active',
      locked_until:             null,
      failed_login_attempts:    0,
      lockup_count:             0,
      updated_at:               new Date().toISOString(),
    })
    .eq('user_id', userId)
    .in('status', RESETTABLE_STATUSES)
    .select('user_id, temp_password_expires_at')
    .maybeSingle()

  // Whatever happens next, nobody keeps a session opened with the old password.
  await revokeAllUserSessions(userId, 'password_reset')

  if (rowError) throw rowError
  if (!updated) {
    // Deactivated or archived by someone else between the read and the write. The password did change, but the account stays off and the IT
    // Administrator is not shown a password for an account that cannot use it.
    throw new AccountSecurityError(
      'The account changed while resetting (it was deactivated or archived). Refresh and try again.',
      'CHANGED_MEANWHILE',
    )
  }

  afterTemporaryPassword(target, actorId, verification)

  return { password, expires_at: updated.temp_password_expires_at ?? expiresAt }
}

/** Audit record, the user's notice and the company copy, once a temporary password is in place. */
function afterTemporaryPassword(target: TargetRow, actorId: string, verification: IdentityVerification): void {
  void closeResetRequestsFor(target.user_id, 'password_changed')

  logEvent({
    user_id:     actorId,
    log_type:    'auth',
    action:      'password_reset_by_it_admin',
    description: `Temporary password issued to ${target.email} (${target.role}); ${VERIFICATION_TEXT[verification]}. Their next sign-in needs the emailed code, then their own new password.`,
  })

  const resetAt = formatManilaTimestamp(new Date().toISOString())

  // Fire-and-forget: the reset has happened; a mail failure must not hide the
  // password from the IT Administrator, who would then reset it again.
  sendPasswordResetByItEmail({
    to:        target.email,
    firstName: target.first_name,
    resetAt,
    validDays: TEMP_PASSWORD_TTL_DAYS,
  }).catch((err: unknown) => {
    console.error(`[account-security] reset notice failed for ${target.email}:`, err instanceof Error ? err.message : String(err))
  })

  // Company copy, like every other password change.
  void actorLabel(actorId).then((resetBy) => sendPasswordResetAlertEmail({
    userEmail: target.email,
    fullName:  fullName(target),
    role:      target.role,
    changedAt: resetAt,
    kind:      'admin_reset',
    resetBy,
  })).catch((err: unknown) => {
    console.error(`[account-security] company alert failed for ${target.email}:`, err instanceof Error ? err.message : String(err))
  })
}

/** The audit action and label each role's own Activate route logs, reused here. */
const ACTIVATE_LOG: Record<BanManagedUserRole, [string, string]> = {
  admin:              ['admin_activated',              'Administrator'],
  client:             ['client_activated',             'Client'],
  driver:             ['driver_activated',             'Driver'],
  general_manager:    ['general_manager_activated',    'General Manager'],
  fleet_manager:      ['fleet_admin_activated',        'Fleet Manager'],
  operations_manager: ['operations_admin_activated',   'Operations Manager'],
  it_admin:           ['it_admin_activated',           'IT Administrator'],
}

function isManagedRole(role: string): role is BanManagedUserRole {
  return role in ACTIVATE_LOG
}

/** Statuses Activate turns back on. */
const REACTIVATABLE_STATUSES = ['deactivated', 'permanently_locked']

/**
 * Activate an account and give it a new temporary password in one step, for an
 * account that was deactivated because its password may be known to someone
 * else. The password is set WHILE the account is still off, so the old one
 * never works again, not even for a moment (Microsoft's compromised-account
 * order: reset, revoke sessions, then re-enable). Returned once, like Reset
 * Password.
 */
export async function activateWithPasswordReset(
  userId:       string,
  actorId:      string,
  verification: IdentityVerification,
): Promise<{ user_id: string; status: string; temporary: TemporaryPassword }> {
  const target = await loadTarget(userId, actorId)

  if (!REACTIVATABLE_STATUSES.includes(target.status)) {
    throw new AccountSecurityError(
      target.status === 'archived'
        ? 'This account is archived. Restore it from the Archive first.'
        : 'This account is already active. Use Reset Password instead.',
      target.status === 'archived' ? 'ARCHIVED' : 'CHANGED_MEANWHILE',
    )
  }
  if (!isManagedRole(target.role)) {
    throw new AccountSecurityError('This kind of account cannot be activated here.', 'NOT_FOUND')
  }

  const password  = generateSecurePassword()
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const { error: authError } = await supabase.auth.admin.updateUserById(userId, { password })
  if (authError) throw new Error(`Could not set the new password: ${authError.message}`)

  // The forced change and the emailed-code step are in place before sign-in reopens.
  const { data: flagged, error: flagError } = await supabase
    .from('users')
    .update({
      must_change_password:     true,
      must_change_reason:       'it_reset',
      temp_password_expires_at: expiresAt,
      reset_code_required:      true,
      updated_at:               new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('status', target.status)
    .select('user_id')
    .maybeSingle()
  if (flagError) throw flagError
  if (!flagged) {
    throw new AccountSecurityError('The account changed meanwhile. Refresh and try again.', 'CHANGED_MEANWHILE')
  }

  const [logAction, label] = ACTIVATE_LOG[target.role]
  // The same path as the role's own Activate (status, lockout counters, unban, audit record).
  let activated: { user_id: string; status: string }
  try {
    activated = await activateUserWithUnban(userId, target.role, logAction, label, actorId)
  } catch (err) {
    // e.g. another IT Administrator holds the one active seat. The account stays
    // off; its password did change, so the next Activate should reset it again.
    throw new AccountSecurityError(
      `${err instanceof Error ? err.message : String(err)} The account is still deactivated.`,
      'CHANGED_MEANWHILE',
    )
  }

  afterTemporaryPassword(target, actorId, verification)

  return { ...activated, temporary: { password, expires_at: expiresAt } }
}
