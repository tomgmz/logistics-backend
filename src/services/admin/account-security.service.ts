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
import { signOutAndBan, unbanAuthUser } from './user-auth-status.service.js'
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
// 2. Lock for investigation: the account is deactivated, signed out everywhere
//    and banned, and the lock records who, when and why. Records stay as they
//    are; the investigation reads the audit and system logs. Nobody signs in as
//    the user, so what the account did stays the user's. Industry pattern:
//    Google Workspace / Microsoft 365 suspend + preserve, not reset-and-log-in.
//    The user is not emailed (no tip-off); at sign-in they see the ordinary
//    "deactivated" message.
// ---------------------------------------------------------------------------

/** Rule refusals the controller answers with 409 (404 for NOT_FOUND). */
export type AccountSecurityCode =
  | 'NOT_FOUND'
  | 'SELF_ACTION'
  | 'ACCOUNT_INACTIVE'
  | 'INVESTIGATION_LOCKED'
  | 'NOT_LOCKED'
  | 'ARCHIVED'
  | 'CHANGED_MEANWHILE'
  | 'VERIFICATION_REQUIRED'

export class AccountSecurityError extends Error {
  constructor(message: string, readonly code: AccountSecurityCode) {
    super(message)
  }
}

/** Statuses that can still sign in (or will after an unlock), so a reset makes sense. */
const RESETTABLE_STATUSES = ['active', 'permanently_locked']

interface TargetRow {
  user_id:                    string
  email:                      string
  first_name:                 string | null
  last_name:                  string | null
  role:                       string
  status:                     string
  investigation_locked_at:    string | null
  investigation_prior_status: string | null
}

const TARGET_COLUMNS =
  'user_id, email, first_name, last_name, role, status, investigation_locked_at, investigation_prior_status'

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

  if (target.investigation_locked_at) {
    throw new AccountSecurityError(
      'This account is locked for investigation. Lift the lock before resetting its password.',
      'INVESTIGATION_LOCKED',
    )
  }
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
    .is('investigation_locked_at', null)
    .select('user_id, temp_password_expires_at')
    .maybeSingle()

  // Whatever happens next, nobody keeps a session opened with the old password.
  await revokeAllUserSessions(userId, 'password_reset')

  if (rowError) throw rowError
  if (!updated) {
    // Deactivated, archived or locked by someone else between the read and the
    // write. The password did change, but the account stays off and the IT
    // Administrator is not shown a password for an account that cannot use it.
    throw new AccountSecurityError(
      'The account changed while resetting (it was deactivated, archived or locked). Refresh and try again.',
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

/**
 * Put the account on hold for an investigation: deactivated, signed out
 * everywhere, login banned, and the lock recorded with its reason.
 */
export async function lockForInvestigation(userId: string, reason: string, actorId: string) {
  const target = await loadTarget(userId, actorId)

  if (target.investigation_locked_at) {
    throw new AccountSecurityError('This account is already locked for investigation.', 'INVESTIGATION_LOCKED')
  }
  if (target.status === 'archived') {
    throw new AccountSecurityError('This account is archived and already cannot sign in.', 'ARCHIVED')
  }

  const { data, error } = await supabase
    .from('users')
    .update({
      status:                     'deactivated',
      investigation_locked_at:    new Date().toISOString(),
      investigation_locked_by:    actorId,
      investigation_reason:       reason,
      investigation_prior_status: target.status,
      updated_at:                 new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('status', target.status)
    .is('investigation_locked_at', null)
    .select('user_id, status, investigation_locked_at')
    .maybeSingle()
  if (error) throw error
  if (!data) {
    throw new AccountSecurityError('The account changed while locking it. Refresh and try again.', 'CHANGED_MEANWHILE')
  }

  // Throws if the ban fails; the row already says locked and every session is
  // already revoked, and this app's sign-in refuses a deactivated account on
  // its own, so the IT Administrator is told rather than the lock undone.
  try {
    await signOutAndBan(userId)
  } catch (err) {
    throw new Error(`Account locked and signed out, but blocking its login at the provider failed: ${(err as Error).message}`)
  }

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'account_locked_for_investigation',
    description: `${target.email} (${target.role}) locked for investigation. Reason: ${reason}`,
  })

  return data
}

/**
 * End the investigation lock. The account goes back to the status it had before
 * (a deactivated account stays deactivated); an account archived meanwhile
 * stays archived and only loses the lock.
 *
 * The lock never touches the password, so by default the old one works again.
 * With resetPassword (a suspected stolen password), a temporary password is set
 * WHILE the account is still locked and returned once, so the old password never
 * works again, not even for a moment (Microsoft's compromised-account order:
 * reset, revoke sessions, then re-enable). Only for an account that reopens.
 */
export async function liftInvestigationLock(
  userId:  string,
  actorId: string,
  opts:    { resetPassword?: boolean; verification?: IdentityVerification } = {},
): Promise<{ user_id: string; status: string; temporary: TemporaryPassword | null }> {
  const target = await loadTarget(userId, actorId)
  if (!target.investigation_locked_at) {
    throw new AccountSecurityError('This account is not locked for investigation.', 'NOT_LOCKED')
  }

  const reopen = target.status === 'deactivated' && target.investigation_prior_status !== 'deactivated'
  if (opts.resetPassword && !opts.verification) {
    throw new AccountSecurityError('Say how you confirmed it is really them.', 'VERIFICATION_REQUIRED')
  }
  if (opts.resetPassword && !reopen) {
    throw new AccountSecurityError(
      'This account stays off after the lock is lifted, so there is no password to reset now. Reset it after it is activated or restored.',
      'ACCOUNT_INACTIVE',
    )
  }

  // Set the new password before sign-in is turned back on.
  let temporary: TemporaryPassword | null = null
  if (opts.resetPassword) {
    const password = generateSecurePassword()
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, { password })
    if (authError) throw new Error(`Could not set the new password: ${authError.message}`)
    temporary = {
      password,
      expires_at: new Date(Date.now() + TEMP_PASSWORD_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
    }
  }

  const { data, error } = await supabase
    .from('users')
    .update({
      investigation_locked_at:    null,
      investigation_locked_by:    null,
      investigation_reason:       null,
      investigation_prior_status: null,
      updated_at:                 new Date().toISOString(),
      ...(reopen ? { status: 'active', locked_until: null, failed_login_attempts: 0, lockup_count: 0 } : {}),
      ...(temporary ? { must_change_password: true, must_change_reason: 'it_reset', temp_password_expires_at: temporary.expires_at, reset_code_required: true } : {}),
    })
    .eq('user_id', userId)
    .eq('status', target.status)
    .not('investigation_locked_at', 'is', null)
    .select('user_id, status')
    .maybeSingle()

  if (error?.code === '23505' && target.role === 'it_admin') {
    throw new AccountSecurityError('Only one IT Administrator can be active, so this account cannot be reopened.', 'CHANGED_MEANWHILE')
  }
  if (error) throw error
  if (!data) {
    throw new AccountSecurityError('The account changed while lifting the lock. Refresh and try again.', 'CHANGED_MEANWHILE')
  }

  if (reopen) {
    try {
      await unbanAuthUser(userId)
    } catch (err) {
      // Never show Active for a login that is still blocked.
      await supabase.from('users').update({ status: 'deactivated' }).eq('user_id', userId)
      throw new Error(`The lock was lifted, but sign-in could not be turned back on (${(err as Error).message}). Use Activate to try again.`)
    }
  }

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'investigation_lock_lifted',
    description: `${target.email} (${target.role}) investigation lock lifted; account is now ${data.status}${temporary ? '; password reset' : ''}`,
  })

  if (temporary && opts.verification) afterTemporaryPassword(target, actorId, opts.verification)

  return { ...data, temporary }
}
