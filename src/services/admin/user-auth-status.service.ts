import { supabase } from '../../lib/supabase.js'
import { assertCompanyNameAvailable } from '../../lib/company-name-unique.js'
import { logEvent } from '../../lib/log-event.js'
import { revokeAllUserSessions } from '../../models/auth/auth.model.js'

/** Effectively permanent ban (~100 years). Supabase requires a duration string. */
const BAN_DURATION = '876000h'

/**
 * Sign the user out everywhere, right now. The Supabase ban alone doesn't do
 * it: this app issues its own JWTs and `authenticate` checks only the session
 * row, never users.status, so without this an archived or deactivated account
 * keeps a working access token for up to 15 minutes. The revoke also
 * broadcasts session_revoked, so open browsers and phones sign out without
 * waiting for their next request. Logged, not thrown: the status change has
 * already landed by the time this runs.
 */
async function signOutEverywhere(userId: string) {
  await revokeAllUserSessions(userId, 'deactivated').catch((err) =>
    console.error(`[user-auth-status] session revoke failed for ${userId}`, err),
  )
}

/**
 * An account the IT Administrator locked for investigation stays off until they
 * lift the lock (account-security.service.ts). Activate and Restore are refused
 * meanwhile, so a Company Administrator cannot reopen it without knowing.
 */
export const INVESTIGATION_LOCK_MESSAGE =
  'This account is locked for an investigation. Only the IT Administrator can lift the lock, from User Management.'

/** Select list fragment both checks below read. */
const STATUS_AND_LOCK = 'user_id, status, investigation_locked_at'

export type BanManagedUserRole =
  | 'admin'
  | 'client'
  | 'driver'
  | 'general_manager'
  | 'fleet_manager'
  | 'operations_manager'
  | 'it_admin'

/**
 * Lock the Supabase Auth identity of an archived ("deleted") user.
 *
 * Delete is a soft archive: the profile row has to outlive the person because
 * audit_logs, messages, notifications and the rest point at it, and deleting
 * the auth user would cascade into it. Without the ban, though, the auth user
 * stays fully live — it can still mint and refresh tokens straight against
 * Supabase — so archiving must close it the same way deactivation does.
 * Throws: a delete that leaves a usable login behind is not a delete.
 */
export async function banArchivedAuthUser(userId: string) {
  try {
    await signOutAndBan(userId)
  } catch (err) {
    throw new Error(`User archived, but locking their login failed: ${(err as Error).message}`)
  }
}

/**
 * Sign out everywhere and ban the Supabase Auth login, for a status the caller
 * has already written (e.g. the General Manager's immediate IT Administrator
 * revocation, which deactivates inside its own transaction). Throws when the ban fails.
 */
export async function signOutAndBan(userId: string) {
  await signOutEverywhere(userId)

  const { error } = await supabase.auth.admin.updateUserById(userId, {
    ban_duration: BAN_DURATION,
  })
  if (error) throw new Error(error.message)
}

/**
 * Bring an archived ("deleted") account back as active: the reverse of the
 * archive. Clears the lockout counters like a reactivation, and lifts the
 * Supabase ban. If the unban fails the status goes back to archived, so the
 * account is never shown as active while its login is still locked.
 *
 * Only one IT Administrator may be active (users_one_active_it_admin), so an
 * archived one cannot come back while another holds the seat; the seat holder
 * hands it over from their own portal instead.
 */
/** The one-General-Manager rule's message (also what the unique index maps to). */
export const ONE_GENERAL_MANAGER_MESSAGE = 'There is already a General Manager. Archive the current one before adding or restoring another.'

/**
 * Only one General Manager that is not archived (users_one_general_manager).
 * Checked before creating or restoring one, so the user gets this message rather
 * than the index's error; the index still settles a race between two requests.
 */
export async function assertNoGeneralManager(): Promise<void> {
  const { count, error } = await supabase
    .from('users')
    .select('user_id', { count: 'exact', head: true })
    .eq('role', 'general_manager')
    .neq('status', 'archived')
  if (error) throw error
  if ((count ?? 0) > 0) throw new Error(ONE_GENERAL_MANAGER_MESSAGE)
}

/** True for the one-General-Manager rule, from either the check or the index. */
export function isOneGeneralManagerError(err: unknown): boolean {
  const m = (err as { message?: unknown })?.message
  return typeof m === 'string' && (m === ONE_GENERAL_MANAGER_MESSAGE || m.includes('users_one_general_manager'))
}

export async function restoreArchivedUser(
  userId: string,
  role: BanManagedUserRole,
  logAction: string,
  entityLabel: string,
  actorId?: string | null,
): Promise<{ user_id: string; status: string }> {
  const { data: existing, error: selErr } = await supabase
    .from('users')
    .select(STATUS_AND_LOCK)
    .eq('user_id', userId)
    .eq('role', role)
    .maybeSingle()

  if (selErr) throw selErr
  if (!existing) throw new Error(`${entityLabel} not found`)
  if (existing.status !== 'archived') throw new Error(`${entityLabel} is not archived`)
  if (existing.investigation_locked_at) throw new Error(INVESTIGATION_LOCK_MESSAGE)

  if (role === 'general_manager') await assertNoGeneralManager()

  // Another client took this company's name while it was archived.
  if (role === 'client') {
    const { data: client, error: cErr } = await supabase
      .from('clients').select('company_name').eq('user_id', userId).maybeSingle()
    if (cErr) throw cErr
    await assertCompanyNameAvailable(client?.company_name, userId)
  }

  if (role === 'it_admin') {
    const { count, error: cntErr } = await supabase
      .from('users')
      .select('user_id', { count: 'exact', head: true })
      .eq('role', 'it_admin')
      .eq('status', 'active')
      .is('render_ends_at', null)
    if (cntErr) throw cntErr
    if ((count ?? 0) > 0) {
      throw new Error('Only one IT Administrator can be active. The current one hands the role over from their own portal.')
    }
  }

  const { data, error } = await supabase
    .from('users')
    .update({
      status:                'active',
      locked_until:          null,
      failed_login_attempts: 0,
      lockup_count:          0,
      ...(role === 'it_admin' ? { render_ends_at: null } : {}),
    })
    .eq('user_id', userId)
    .eq('role', role)
    .eq('status', 'archived')
    .is('investigation_locked_at', null)
    .select('user_id, status')
    .maybeSingle()

  // Another IT Administrator became active between the check and the update.
  if (error?.code === '23505' && role === 'it_admin') {
    throw new Error('Only one IT Administrator can be active. The current one hands the role over from their own portal.')
  }
  if (error) throw error
  if (!data) throw new Error(`${entityLabel} not found or could not be restored`)

  try {
    await unbanAuthUser(userId)
  } catch (err) {
    await supabase.from('users').update({ status: 'archived' }).eq('user_id', userId)
    throw new Error(`${entityLabel} could not be restored: unlocking their login failed (${(err as Error).message})`)
  }

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      logAction,
    description: `${entityLabel} ${userId} restored from the archive`,
  })

  return data as { user_id: string; status: string }
}

/** Undo banArchivedAuthUser when an archived account is brought back. */
export async function unbanAuthUser(userId: string) {
  const { error } = await supabase.auth.admin.updateUserById(userId, {
    ban_duration: 'none',
  })
  if (error) throw error
}

export async function deactivateUserWithBan(
  userId: string,
  role: BanManagedUserRole,
  logAction: string,
  entityLabel: string,
  actorId?: string | null,
): Promise<{ user_id: string; status: string }> {
  const { data: existing, error: selErr } = await supabase
    .from('users')
    .select('user_id, status')
    .eq('user_id', userId)
    .eq('role', role)
    .neq('status', 'archived')
    .maybeSingle()

  if (selErr) throw selErr
  if (!existing) throw new Error(`${entityLabel} not found`)
  if (existing.status === 'deactivated') throw new Error(`${entityLabel} is already deactivated`)

  const { data, error } = await supabase
    .from('users')
    .update({ status: 'deactivated' })
    .eq('user_id', userId)
    .eq('role', role)
    .neq('status', 'archived')
    .select('user_id, status')
    .maybeSingle()

  if (error) throw error
  if (!data) throw new Error(`${entityLabel} not found or could not be deactivated`)

  await signOutEverywhere(userId)

  const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
    ban_duration: BAN_DURATION,
  })
  if (authError) console.error(`Auth ban failed for ${userId}: ${authError.message}`)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      logAction,
    description: `${entityLabel} ${userId} deactivated`,

  })

  return data as { user_id: string; status: string }
}

export async function activateUserWithUnban(
  userId: string,
  role: BanManagedUserRole,
  logAction: string,
  entityLabel: string,
  actorId?: string | null,
): Promise<{ user_id: string; status: string }> {
  const { data: existing, error: selErr } = await supabase
    .from('users')
    .select(STATUS_AND_LOCK)
    .eq('user_id', userId)
    .eq('role', role)
    .neq('status', 'archived')
    .maybeSingle()

  if (selErr) throw selErr
  if (!existing) throw new Error(`${entityLabel} not found`)
  if (existing.investigation_locked_at) throw new Error(INVESTIGATION_LOCK_MESSAGE)
  if (existing.status === 'active') throw new Error(`${entityLabel} is already active`)

  // Reactivating has to clear the lockout counters too, not just the status.
  // This used to set `status` alone, which meant a user reactivated out of
  // `permanently_locked` came back still carrying lockup_count = 3 and was
  // permanently re-locked by their very next wrong password — the reactivation
  // looked like it worked and then silently didn't. The reset path clears the
  // same four fields, so both ways back in now behave identically.
  const { data, error } = await supabase
    .from('users')
    .update({
      status:                'active',
      locked_until:          null,
      failed_login_attempts: 0,
      lockup_count:          0,
      // A returning IT Admin comes back as the seat holder, not mid-render (a
      // stale end date would also let them slip past users_one_active_it_admin).
      ...(role === 'it_admin' ? { render_ends_at: null } : {}),
    })
    .eq('user_id', userId)
    .eq('role', role)
    .neq('status', 'archived')
    .is('investigation_locked_at', null)
    .select('user_id, status')
    .maybeSingle()

  if (error?.code === '23505' && role === 'it_admin') {
    throw new Error('Only one IT Administrator can be active. The current one hands the role over from their own portal.')
  }
  if (error) throw error
  if (!data) throw new Error(`${entityLabel} not found or could not be activated`)

  const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
    ban_duration: 'none',
  })
  if (authError) console.error(`Auth unban failed for ${userId}: ${authError.message}`)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      logAction,
    description: `${entityLabel} ${userId} reactivated`,

  })

  return data as { user_id: string; status: string }
}
