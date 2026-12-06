import { supabase } from '../../lib/supabase.js'
import * as ITAdminModel from '../../models/admin/it-admin.model.js'
import { activateUserWithUnban, banArchivedAuthUser, deactivateUserWithBan, signOutAndBan } from './user-auth-status.service.js'
import * as WebauthnModel from '../../models/auth/webauthn.model.js'
import { ITAdminHandover, ITAdminSuccessorInput, StartHandoverInput, UpdateITAdminInput } from '../../types/it-admin.types.js'
import { logEvent } from '../../lib/log-event.js'
import { formatManilaTimestamp, generateSecurePassword, sendItAdminRevokedEmail, sendItAdminTakeoverEmail, sendWelcomeEmail, TEMP_PASSWORD_TTL_DAYS } from '../../lib/mailer.js'
import { logSystem } from '../../lib/log-system.js'
import { deleteAuthUserSafely } from '../../lib/auth-helpers.js'
import { invalidateUserPermissions } from '../../middlewares/moduleAccess.middleware.js'
import * as ResetModel from '../../models/auth/password-reset.model.js'
import { assertPhoneAvailable, PHONE_TAKEN_MESSAGE } from '../../lib/phone-unique.js'
import { errorMessage } from '../../lib/error-message.js'
import { invalidateStandinCache } from '../../lib/it-standin.js'
import * as notificationModel from '../../models/notification/notification.model.js'
import * as push from '../messaging/push.service.js'
import { broadcast } from '../../lib/realtime.js'
import type { CreateNotificationInput, NotificationRow } from '../../types/notification.types.js'

/** An error the controller can turn into a specific status code. */
function coded(message: string, code: string): Error {
  const err = new Error(message)
  ;(err as any).code = code
  return err
}

/** The render target: how long a handover is expected to take (not a deadline). */
export const RENDER_DAYS = 30

/**
 * Refuse to take the seat holder (the active IT Admin not serving a render
 * period) out of service.
 *
 * This is not bureaucratic tidiness. Every staff password reset routes to the
 * 'it_admin' queue, a Company Admin is refused on those rows by
 * assertOwnsRequest(), and recipient lookups filter on status = 'active' — so
 * with nobody active, staff resets become invisible AND unactionable, with only a
 * console.error to show for it.
 *
 * The seat only changes hands through the handover. A predecessor still serving
 * their render period may be deactivated early: the seat holder covers the queue.
 */
async function assertNotSeatHolder(userId: string): Promise<void> {
  const seat = await ITAdminModel.findSeatHolders()
  if (seat.some((s) => s.user_id === userId)) {
    throw coded(
      'This is the current IT Administrator. The role changes hands only when they hand it ' +
      'over to a successor — removing them outright would leave every staff password ' +
      'reset with nobody able to action it.',
      'LAST_IT_ADMIN',
    )
  }
}

/**
 * Refuse to let someone switch off their own IT Admin account.
 *
 * The routes are gated with authorize('admin','it_admin'), so an IT Admin reaches
 * these endpoints — and findAll() hides the caller from their own list, so they
 * cannot even see that they are the last one before doing it.
 */
function assertNotSelf(userId: string, actorId?: string | null): void {
  if (actorId && actorId === userId) {
    throw coded(
      'You cannot deactivate or remove your own IT Administrator account.',
      'IT_ADMIN_SELF_ACTION',
    )
  }
}

export async function getAllITAdmins(actorId?: string | null) {
  return ITAdminModel.findAll(actorId ?? undefined)
}

export async function getITAdminById(userId: string) {
  const itAdmin = await ITAdminModel.findById(userId)
  if (!itAdmin) throw new Error('IT Administrator not found')
  return itAdmin
}

export async function updateITAdmin(
  userId:   string,
  input:    UpdateITAdminInput,
  actorId?: string | null,
) {
  await assertPhoneAvailable(input.phone, userId)

  if (input.email) {
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
      email: input.email,
    })
    if (authError) throw new Error(`Auth update failed: ${authError.message}`)
  }

  const result = await ITAdminModel.update(userId, input)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_updated',
    description: `IT Administrator ${userId} updated`,
  })

  return result
}

export async function deleteITAdmin(
  userId:   string,
  actorId?: string | null,
) {
  assertNotSelf(userId, actorId)
  await assertNotSeatHolder(userId)

  const result = await ITAdminModel.remove(userId)
  await banArchivedAuthUser(userId)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_archived',
    description: `IT Administrator ${userId} archived`,
  })

  return result
}

export async function deactivateITAdmin(
  userId:   string,
  actorId:  string | null | undefined,
  reason:   string,
  notify = false,
) {
  assertNotSelf(userId, actorId)
  await assertNotSeatHolder(userId)

  // deactivateUserWithBan also signs them out everywhere.
  const result = await deactivateUserWithBan(userId, 'it_admin', 'it_admin_deactivated', 'IT Administrator', actorId, reason, notify)
  invalidateUserPermissions(userId)

  return result
}

export async function activateITAdmin(
  userId:   string,
  actorId?: string | null,
) {
  return activateUserWithUnban(userId, 'it_admin', 'it_admin_activated', 'IT Administrator', actorId)
}

/* ── Handover ──────────────────────────────────────────────────────────────
 *
 * Two steps since 2026-10-25 (migration 20261025010000_it_admin_handover_two_step):
 *
 *   1. The IT Admin STARTS the handover on themselves: their 30-day render begins
 *      (users.render_ends_at). The successor may be named now or later.
 *   2. They ADD the successor whenever one is found: an it_admin account with an
 *      emailed temporary password (7 days).
 *   3. The successor CONFIRMS by setting their own password (first sign-in, or
 *      the IT Admin emailed-code reset). completeHandoverOnConfirm closes the
 *      handover: the successor holds the role from then on.
 *   4. The outgoing IT Admin KEEPS their access until their render date
 *      (users.render_ends_at), alongside the new one (user 2026-12-06: they were
 *      archived a minute after the replacement confirmed, 29 days early). Google
 *      Workspace and Microsoft Entra recommend two or more top admins; NIST SP
 *      800-53 PS-4 / ISO 27001 A.5.11 remove access at the end of employment,
 *      not when a successor activates. archiveFinishedRenders (render
 *      scheduler) archives them on that date; they can leave sooner with
 *      Finish Handover (finishRender), and the new IT Admin can deactivate or
 *      archive them from User Management. An emergency takeover, a revoked
 *      (deactivated) IT Admin, or one already past the date is archived at
 *      confirmation, as before.
 *
 * The 30 days is a target only. Without a confirmed successor the outgoing IT
 * Admin stays active past it, because there must never be zero IT Admins: every
 * password reset routes to the it_admin queue.
 */

/**
 * The General Manager handles the handover whenever the IT Administrator is
 * not there (user 2026-11-27; replaces the named Company Administrator
 * stand-in of 2026-11-06). There is only ever one General Manager
 * (one-general-manager), so nobody is "named": the stand-in is whoever is the
 * active General Manager, read fresh each time. A General Manager replaced
 * mid-handover therefore hands it on to the new one by itself.
 */
async function findActiveGm() {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, role, status, first_name, last_name, email')
    .eq('role', 'general_manager')
    .eq('status', 'active')
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data ?? null
}

/**
 * The open handover `actorId` may act on, or a coded refusal: the outgoing IT
 * Admin's own, or (with allowStandin) the active General Manager's, at any
 * point of the handover (they step in whenever the IT Administrator is not
 * there). The General Manager may add / re-send / replace the successor; only
 * the outgoing IT Admin may cancel.
 */
async function openHandoverOf(actorId: string, opts: { allowStandin?: boolean } = {}) {
  const handover = await ITAdminModel.findOpenHandover()
  const isOutgoing = !!handover && handover.outgoing_id === actorId
  const isStandin  = !!handover && !!opts.allowStandin && (await findActiveGm())?.user_id === actorId
  if (!handover || (!isOutgoing && !isStandin)) {
    throw coded('There is no handover in progress on your account.', 'NO_OPEN_HANDOVER')
  }
  return handover
}

/** In-app + push notice to one or more users about the handover. Best effort. */
async function notifyHandover(userIds: string[], title: string, body: string, actionUrl: string): Promise<void> {
  try {
    if (!userIds.length) return
    const type = 'it_admin.handover'
    const data = { type, action_url: actionUrl }
    const rows: CreateNotificationInput[] = userIds.map((user_id) => ({ user_id, type, title, body, booking_id: null, data }))
    const inserted = await notificationModel.insertMany(rows)
    void Promise.allSettled(inserted.map((row: NotificationRow) =>
      broadcast(`notifications:user:${row.user_id}`, 'new_notification', row)))
    void push.sendToUsers(userIds, { title, body, data })
  } catch (err) {
    console.error('[it-admin] handover notice failed', err)
  }
}

function personName(u: { first_name: string | null; last_name: string | null; email?: string | null } | null): string {
  return (u ? `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() : '') || u?.email || 'the General Manager'
}

const GM_DASHBOARD = '/general_manager/dashboard'

/**
 * Emergency takeover (2026-11-27): the General Manager starts a handover on an
 * IT Administrator who can't be reached. They are emailed and told at once and
 * can cancel within this many days (Bitwarden / LastPass emergency access,
 * Apple account recovery: a waiting period the owner can stop). After it the
 * General Manager takes over exactly as on an overdue resignation.
 */
export const EMERGENCY_WAIT_DAYS = 3

/** Started by the General Manager, not by the IT Administrator on themselves. */
function isEmergency(h: ITAdminHandover): boolean {
  return !!h.created_by && h.created_by !== h.outgoing_id
}

/**
 * The General Manager asks to take over an IT Administrator who can't be
 * reached (active but silent, locked, or deactivated).
 */
export async function startEmergencyTakeover(reason: string, actorId: string) {
  const gm = await findActiveGm()
  if (!gm || gm.user_id !== actorId) throw coded('Only the General Manager can take over the IT Administrator role.', 'NOT_GM')
  const seat = await ITAdminModel.findSeatForTakeover()
  if (!seat) {
    throw coded('There is no IT Administrator to take over. Add the new IT Administrator instead.', 'SEAT_EMPTY')
  }
  let handover: ITAdminHandover | null
  try {
    handover = await ITAdminModel.startEmergencyHandover(seat.user_id, gm.user_id, reason, EMERGENCY_WAIT_DAYS)
  } catch (err) {
    if ((err as Error).message === 'HANDOVER_OPEN') throw rpcRefusal('HANDOVER_OPEN')!
    throw err
  }
  if (!handover) throw coded('The IT Administrator changed meanwhile. Reload and try again.', 'SEAT_CHANGED')
  invalidateUserPermissions(seat.user_id)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_takeover_requested',
    description: `General Manager ${personName(gm)} asked to take over from IT Administrator ${seat.email} (${seat.user_id}); takes effect ${handover.render_due_at} unless cancelled. Reason: ${reason}`,
  })

  const takesOverAt = formatManilaTimestamp(handover.render_due_at)
  // Email first: an IT Administrator who has gone quiet may never open the app.
  void sendItAdminTakeoverEmail({ to: seat.email, firstName: seat.first_name ?? null, gmName: personName(gm), reason, takesOverAt })
    .catch((err: unknown) => logSystem({
      log_level: 'error', event_type: 'auth_event', source: 'it-admin.service',
      message:   `IT Administrator takeover email failed for ${seat.email}: ${errorMessage(err)}`,
    }))
  void notifyHandover([seat.user_id], 'The General Manager asked to take over your role',
    `${personName(gm)} could not reach you. If you are still here, choose Cancel Handover before ${takesOverAt}; otherwise they take over then.`,
    '/it_admin/dashboard')
  const admins = await notificationModel.resolveUserIdsByRoles(['admin']).catch(() => [] as string[])
  void notifyHandover(admins, 'IT Administrator takeover requested',
    `${personName(gm)} (General Manager) asked to take over the IT Administrator role; it takes effect ${takesOverAt} unless the IT Administrator cancels.`,
    '/admin/dashboard')
  return { handover }
}

/**
 * No IT Administrator account at all (and no handover open): the General
 * Manager adds one directly, with an emailed temporary password (2026-11-27).
 */
export async function addItAdminToEmptySeat(input: ITAdminSuccessorInput, actorId: string) {
  const gm = await findActiveGm()
  if (!gm || gm.user_id !== actorId) throw coded('Only the General Manager can add the IT Administrator.', 'NOT_GM')
  if (await ITAdminModel.findOpenHandover()) throw rpcRefusal('HANDOVER_OPEN')!
  if (await ITAdminModel.findSeatForTakeover()) {
    throw coded('There is already an IT Administrator. Use Take Over if they cannot be reached.', 'SEAT_TAKEN')
  }
  const returning = await resolveSuccessorEmail(input)
  if (returning) {
    // The same archived account takes the empty seat (2026-12-06).
    await assertPhoneAvailable(input.phone, returning)
    const password = await reopenAuth(returning)
    const { data: back, error: backErr } = await supabase.from('users')
      .update({
        status: 'active', must_change_password: true, render_ends_at: null,
        locked_until: null, failed_login_attempts: 0, lockup_count: 0,
        first_name: input.first_name, last_name: input.last_name,
        middle_name: input.middle_name ?? null, suffix: input.suffix ?? null, phone: input.phone ?? null,
      })
      .eq('user_id', returning).eq('role', 'it_admin').eq('status', 'archived')
      .select('*').maybeSingle()
    if (backErr || !back) {
      await banArchivedAuthUser(returning).catch(() => {})
      if (backErr?.code === '23505') throw coded('There is already an IT Administrator. Reload the page.', 'SEAT_TAKEN')
      if (backErr) throw backErr
      throw coded('That account is no longer archived. Reload and try again.', 'NOT_ARCHIVED')
    }
    invalidateUserPermissions(returning)
    sendWelcomeEmail({ to: input.email, firstName: input.first_name ?? null, role: 'it_admin', password })
      .catch((err: unknown) => console.error(`WELCOME_EMAIL_FAILED for returning it_admin ${returning}:`, errorMessage(err)))
    logEvent({
      user_id:     actorId,
      log_type:    'user_management',
      action:      'it_admin_added_by_gm',
      description: `No IT Administrator on record: General Manager ${personName(gm)} brought back the archived IT Administrator ${input.email} (${returning})`,
    })
    return back
  }
  await assertPhoneAvailable(input.phone)

  const password = generateSecurePassword()
  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email: input.email, password, email_confirm: true, user_metadata: { role: 'it_admin' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)
  const id = authData.user.id
  let created
  try {
    created = await ITAdminModel.create(id, { ...input, created_by: actorId } as Parameters<typeof ITAdminModel.create>[1])
  } catch (err) {
    const ok = await deleteAuthUserSafely(id)
    if (!ok) console.error('ROLLBACK FAILED. Orphan auth user with ID:', id)
    if ((err as { code?: string })?.code === '23505') {
      throw coded('There is already an IT Administrator. Reload the page.', 'SEAT_TAKEN')
    }
    throw err
  }
  sendWelcomeEmail({ to: input.email, firstName: input.first_name ?? null, role: 'it_admin', password })
    .catch((err: unknown) => console.error(`WELCOME_EMAIL_FAILED for it_admin ${id}:`, errorMessage(err)))
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_added_by_gm',
    description: `No IT Administrator on record: General Manager ${personName(gm)} added ${input.email} (${id})`,
  })
  return created
}

/**
 * Refuse to deactivate or archive the General Manager while they stand in as
 * IT Administrator: that would leave the IT seat with nobody until the new IT
 * Administrator confirms. Before day 30 nothing is refused; whoever is General
 * Manager on day 30 takes over.
 */
export async function assertNotStandin(userId: string): Promise<void> {
  const handover = await ITAdminModel.findOpenHandover()
  if (!handover || !handover.standin_activated_at || handover.standin_id !== userId) return
  throw coded(
    'This General Manager is standing in as IT Administrator. They can be deactivated or archived once the new IT Administrator has set their password.',
    'STANDIN_LOCKED',
  )
}

/** Record the current General Manager on the handover (for the panels and the log). */
async function pointStandinAtGm(handover: ITAdminHandover, gm: { user_id: string }) {
  if (handover.standin_id === gm.user_id) return
  await ITAdminModel.updateHandover(handover.handover_id, {
    standin_id:       gm.user_id,
    standin_named_at: new Date().toISOString(),
  })
}

/**
 * Day 30 (render scheduler): an overdue handover with no confirmed successor
 * hands the IT Administrator powers to the active General Manager and archives
 * the outgoing IT Admin. With no active General Manager nothing happens (the
 * outgoing stays, as before) and the outgoing IT Admin is told. Returns how
 * many stand-ins took over.
 */
export async function activateOverdueStandins(): Promise<number> {
  const handover = await ITAdminModel.findOpenHandover()
  if (!handover || handover.standin_activated_at) return 0
  if (new Date(handover.render_due_at).getTime() > Date.now()) return 0

  // A successor who has already set their password is completed by
  // completeMissedHandovers, not taken over.
  if (handover.successor_id) {
    const { data: succ } = await supabase.from('users')
      .select('must_change_password, status').eq('user_id', handover.successor_id).maybeSingle()
    if (succ && succ.status === 'active' && !succ.must_change_password) return 0
  }

  const standin = await findActiveGm()
  if (!standin) {
    console.error('[it-admin] no active General Manager to take over; the outgoing IT Administrator stays')
    void notifyHandover([handover.outgoing_id], 'Nobody can take over yet',
      'There is no active General Manager to take over the IT Administrator work, so your account stays open. Add your replacement.',
      '/it_admin/dashboard')
    return 0
  }

  // Guarded on still-not-activated, so two server instances act once.
  const { data: claimed, error } = await supabase
    .from('it_admin_handovers')
    .update({ standin_activated_at: new Date().toISOString(), standin_id: standin.user_id, standin_named_at: new Date().toISOString() })
    .eq('handover_id', handover.handover_id)
    .is('standin_activated_at', null)
    .is('ended_at', null)
    .is('cancelled_at', null)
    .select('handover_id')
  if (error) throw error
  if (!claimed?.length) return 0
  invalidateStandinCache()
  invalidateUserPermissions(standin.user_id)

  // The resigned IT Administrator's 30 days are up: their account closes now.
  await archiveAccount(handover.outgoing_id).catch((err) =>
    console.error('[it-admin] archiving the outgoing IT Administrator failed', handover.outgoing_id, err))

  logEvent({
    user_id:     null,
    log_type:    'user_management',
    action:      'it_admin_standin_activated',
    description: `${isEmergency(handover) ? 'Emergency takeover not cancelled within the waiting period' : 'IT Administrator render overdue with no confirmed replacement'}: General Manager ${personName(standin)} (${standin.user_id}) now holds the IT Administrator powers; the outgoing IT Administrator ${handover.outgoing_id} was archived`,
  })

  void notifyHandover([standin.user_id], 'You are now standing in as IT Administrator',
    (isEmergency(handover) ? 'The IT Administrator did not cancel the takeover. ' : 'No replacement IT Administrator confirmed within 30 days. ') +
    'You now have the IT Administrator pages (User Management, password resets, Logs) until the new IT Administrator sets their password. Add them from your dashboard.',
    GM_DASHBOARD)
  // The Company Administrators should know who holds IT now.
  const others = await notificationModel.resolveUserIdsByRoles(['admin']).catch(() => [] as string[])
  void notifyHandover(others, 'IT Administrator stand-in',
    `${personName(standin)} (General Manager) is standing in as IT Administrator until a new IT Administrator starts.`,
    '/admin/dashboard')
  return 1
}

/** Turns an RPC's RAISE into the same coded refusal the controller maps. */
function rpcRefusal(message: string): Error | null {
  for (const [token, text] of [
    ['NOT_SEAT_HOLDER',   'Only the current IT Administrator can start a handover.'],
    ['HANDOVER_OPEN',     'A handover is already in progress.'],
    ['NO_OPEN_HANDOVER',  'There is no handover in progress on your account.'],
    ['SUCCESSOR_PENDING', 'A replacement is already waiting to confirm. Replace them first.'],
  ] as const) {
    if (message.includes(token)) return coded(text, token)
  }
  return null
}

/**
 * Where the caller stands: holding the role (no handover), or rendering, with
 * the successor (if any) and whether they have confirmed yet.
 */
export async function getHandoverStatus(actorId: string) {
  const handover  = await ITAdminModel.findOpenHandover()
  const gm        = await findActiveGm()
  const actorIsGm = gm?.user_id === actorId
  // The General Manager sees the handover from its first day (user 2026-11-27).
  const isStandin = !!handover && actorIsGm
  const mine      = handover && (handover.outgoing_id === actorId || isStandin) ? handover : null

  // With nothing open, the General Manager sees who holds the seat (or that
  // nobody does), for Take Over / Add the IT Administrator.
  let seat: { user_id: string; email: string; first_name: string | null; last_name: string | null; status: string; last_login_at: string | null } | null = null
  if (actorIsGm && !handover) seat = await ITAdminModel.findSeatForTakeover()

  let successor: {
    user_id: string; email: string; first_name: string | null; last_name: string | null
    temp_password_expires_at: string | null
  } | null = null
  if (mine?.successor_id) {
    const { data } = await supabase
      .from('users')
      .select('user_id, email, first_name, last_name, temp_password_expires_at')
      .eq('user_id', mine.successor_id)
      .maybeSingle()
    successor = data ?? null
  }

  // The IT Administrator the handover is about, for the General Manager's
  // Revoke / Restore (a revoked one is deactivated, not archived).
  let outgoing: { user_id: string; email: string; first_name: string | null; last_name: string | null; status: string } | null = null
  if (mine && isStandin) {
    const { data } = await supabase
      .from('users')
      .select('user_id, email, first_name, last_name, status')
      .eq('user_id', mine.outgoing_id)
      .maybeSingle()
    outgoing = data ?? null
  }

  // Who takes (or took) over: the General Manager of the day.
  const standin = gm
    ? { user_id: gm.user_id, email: gm.email, first_name: gm.first_name, last_name: gm.last_name }
    : null

  // After a handover closed: the previous IT Admin still has access until their
  // render date. They see it as `rendering`; the new one sees `predecessors`.
  let rendering: { render_ends_at: string } | null = null
  let predecessors: { user_id: string; email: string; first_name: string | null; last_name: string | null; render_ends_at: string }[] = []
  if (!mine && !actorIsGm) {
    const list = await findRenderingPredecessors()
    const self = list.find((u) => u.user_id === actorId)
    if (self) rendering = { render_ends_at: self.render_ends_at as string }
    else predecessors = list as typeof predecessors
  }

  return {
    render_days: RENDER_DAYS,
    emergency_wait_days: EMERGENCY_WAIT_DAYS,
    /** The caller is the previous IT Admin: their replacement holds the role; access ends on this date (Finish Handover leaves sooner). */
    rendering,
    /** The caller holds the role: previous IT Admins who still have access until their render date. */
    predecessors,
    /** 'outgoing' = the resigning IT Admin; 'standin' = the General Manager, who handles it when the IT Administrator is not there. */
    viewer: mine ? (isStandin ? 'standin' : 'outgoing') : actorIsGm ? 'standin' : null,
    /** General Manager with nothing open: the IT Administrator on record, or null when the seat is empty. */
    seat: actorIsGm && !handover ? seat : undefined,
    handover: mine && {
      handover_id:    mine.handover_id,
      reason:         mine.reason,
      started_at:     mine.started_at,
      render_due_at:  mine.render_due_at,
      overdue:        new Date(mine.render_due_at).getTime() < Date.now(),
      successor,
      standin,
      standin_active: !!mine.standin_activated_at,
      /** Started by the General Manager because the IT Administrator could not be reached. */
      emergency:      isEmergency(mine),
      /** General Manager only: the IT Administrator being replaced. */
      outgoing,
      /** The General Manager revoked them at once (suspended, can be restored until a replacement confirms). */
      revoked:        !!mine.standin_activated_at && outgoing?.status === 'deactivated',
    },
  }
}

/**
 * Step 1: start the render. With `successor` given, also step 2 in the same
 * call (the replacement is already known).
 */
export async function startHandover(input: StartHandoverInput, actorId: string) {
  // Checked before the render starts: a handover never exists without someone
  // to take over, so the outgoing IT Admin can't stay past the 30 days.
  const gm = await findActiveGm()
  if (!gm) {
    throw coded('There is no active General Manager to take over if your replacement has not started in 30 days. Ask for a General Manager account first.', 'BAD_STANDIN')
  }

  const { data, error } = await supabase.rpc('start_it_admin_handover', {
    p_outgoing_id: actorId,
    p_reason:      input.reason,
    p_render_days: RENDER_DAYS,
  })
  if (error) throw rpcRefusal(error.message) ?? new Error(`Could not start the handover: ${error.message}`)

  const handover = data as ITAdminHandover
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_handover_started',
    description: `IT Administrator handover started; render target ${handover.render_due_at}. Reason: ${input.reason}`,
  })

  // A failed successor here leaves a started handover with none added yet,
  // which the panel shows with "Add your replacement": nothing to undo.
  await pointStandinAtGm(handover, gm)
  const due = new Date(handover.render_due_at).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', month: 'long', day: 'numeric', year: 'numeric',
  })
  void notifyHandover([gm.user_id], 'The IT Administrator is leaving',
    `You handle the handover whenever the IT Administrator is not there: you can add, re-send or replace their replacement from your dashboard. If nobody has set their password by ${due}, you take over the IT Administrator's work until the new IT Administrator starts.`,
    GM_DASHBOARD)
  const successor = input.successor ? await addSuccessor(input.successor, actorId) : null
  return { handover, successor }
}

const EMAIL_TAKEN_MESSAGE = 'This email is already used by another account.'
const ARCHIVED_IT_ADMIN_MESSAGE = 'This email belongs to an archived IT Administrator account. Bring that account back instead of creating a new one.'

/**
 * Who already uses this email (2026-12-06). Every account keeps its email
 * when archived (Supabase Auth and users_email_key are unique), so a new
 * account can never take it: 'archived_it_admin' can be brought back instead.
 */
async function emailOwner(email: string) {
  const existing = await ITAdminModel.findByEmail(email)
  if (!existing) return { kind: 'free' as const, existing: null }
  if (existing.role === 'it_admin' && existing.status === 'archived') return { kind: 'archived_it_admin' as const, existing }
  return { kind: 'taken' as const, existing }
}

/**
 * Continue on the replacement form (2026-12-06): checks the email and mobile
 * before the password step, so a taken one shows under its field at once
 * instead of after the password. The add itself checks again.
 */
export async function checkSuccessorDetails(input: { email: string; phone?: string }) {
  const owner = await emailOwner(input.email)
  let phone: 'free' | 'taken' = 'free'
  try {
    // An archived IT Administrator brought back keeps their own number.
    await assertPhoneAvailable(input.phone, owner.kind === 'archived_it_admin' ? owner.existing.user_id : null)
  } catch (err) {
    if ((err as { status?: number })?.status !== 409) throw err
    phone = 'taken'
  }
  return {
    email: owner.kind,
    email_message: owner.kind === 'taken' ? EMAIL_TAKEN_MESSAGE : owner.kind === 'archived_it_admin' ? ARCHIVED_IT_ADMIN_MESSAGE : null,
    archived: owner.kind === 'archived_it_admin'
      ? {
          first_name:  owner.existing.first_name,
          last_name:   owner.existing.last_name,
          middle_name: owner.existing.middle_name,
          suffix:      owner.existing.suffix,
          phone:       owner.existing.phone,
        }
      : null,
    phone,
    phone_message: phone === 'taken' ? PHONE_TAKEN_MESSAGE : null,
  }
}

/**
 * The email's owner decides the path: free → a new account; an archived IT
 * Administrator → bring them back when asked (reuse_archived); anyone else → refused.
 */
async function resolveSuccessorEmail(input: ITAdminSuccessorInput) {
  const owner = await emailOwner(input.email)
  if (owner.kind === 'taken') throw coded(EMAIL_TAKEN_MESSAGE, 'EMAIL_TAKEN')
  if (owner.kind === 'archived_it_admin' && !input.reuse_archived) throw coded(ARCHIVED_IT_ADMIN_MESSAGE, 'ARCHIVED_IT_ADMIN')
  return owner.kind === 'archived_it_admin' ? owner.existing.user_id : null
}

/** A fresh temporary password and the sign-in ban lifted, for an archived account coming back. */
async function reopenAuth(userId: string): Promise<string> {
  const password = generateSecurePassword()
  const { error } = await supabase.auth.admin.updateUserById(userId, { password, ban_duration: 'none' })
  if (error) throw new Error(`Could not reopen the account's sign-in: ${error.message}`)
  return password
}

/** Bring an archived IT Administrator back as the open handover's replacement. */
async function bringBackSuccessor(handover: ITAdminHandover, userId: string, input: ITAdminSuccessorInput, actorId: string) {
  await assertPhoneAvailable(input.phone, userId)
  const password = await reopenAuth(userId)
  let back
  try {
    back = await ITAdminModel.bringBackAsSuccessor(handover.outgoing_id, userId, {
      first_name:  input.first_name,
      last_name:   input.last_name,
      middle_name: input.middle_name ?? null,
      suffix:      input.suffix ?? null,
      phone:       input.phone ?? null,
    })
  } catch (err) {
    // Nothing changed in the database: close the sign-in again.
    await banArchivedAuthUser(userId).catch((e) => console.error('[it-admin] re-ban after a failed bring-back failed', userId, e))
    const msg = (err as Error).message
    if (msg === 'NOT_ARCHIVED') throw coded('That account is no longer archived. Reload and try again.', 'NOT_ARCHIVED')
    throw rpcRefusal(msg) ?? err
  }
  invalidateUserPermissions(userId)
  sendWelcomeEmail({ to: input.email, firstName: input.first_name ?? null, role: 'it_admin', password })
    .catch((err: unknown) => console.error(`WELCOME_EMAIL_FAILED for returning it_admin ${userId}:`, errorMessage(err)))
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_successor_added',
    description: `Archived IT Administrator ${input.email} (${userId}) brought back as the replacement; the handover ends when they set their own password`,
  })
  return back
}

/** Step 2: the successor's account, created with an emailed temporary password. */
export async function addSuccessor(input: ITAdminSuccessorInput, actorId: string) {
  const handover = await openHandoverOf(actorId, { allowStandin: true })
  if (handover.successor_id) throw rpcRefusal('SUCCESSOR_PENDING')!
  // An emergency takeover's waiting period is the IT Administrator's chance to
  // say "I'm here": a replacement confirming inside it would close their
  // account before it ends. The General Manager adds one once it is over.
  if (isEmergency(handover) && handover.outgoing_id !== actorId && !handover.standin_activated_at) {
    throw coded(`You can add the new IT Administrator once the waiting period ends (${formatManilaTimestamp(handover.render_due_at)}), if the IT Administrator has not cancelled.`, 'TAKEOVER_WAITING')
  }
  const returning = await resolveSuccessorEmail(input)
  if (returning) return bringBackSuccessor(handover, returning, input, actorId)
  await assertPhoneAvailable(input.phone)

  const password = generateSecurePassword()
  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email:         input.email,
    password,
    email_confirm: true,
    user_metadata: { role: 'it_admin' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)
  const incomingId = authData.user.id

  const { data: created, error: rpcError } = await supabase.rpc('add_it_admin_successor', {
    // The RPC finds the handover by its outgoing IT Admin (also when the
    // stand-in adds the successor; the audit log below names the real actor).
    p_outgoing_id: handover.outgoing_id,
    p_incoming_id: incomingId,
    p_email:       input.email,
    p_first_name:  input.first_name,
    p_last_name:   input.last_name,
    p_middle_name: input.middle_name ?? null,
    p_suffix:      input.suffix ?? null,
    p_phone:       input.phone ?? null,
  })
  if (rpcError) {
    // The RPC rolled back; only the Auth identity made a moment ago is left.
    const ok = await deleteAuthUserSafely(incomingId)
    if (!ok) console.error('ROLLBACK FAILED. Orphan auth user with ID:', incomingId)
    throw rpcRefusal(rpcError.message) ?? new Error(`Could not add the replacement: ${rpcError.message}`)
  }

  sendWelcomeEmail({ to: input.email, firstName: input.first_name ?? null, role: 'it_admin', password })
    .catch((err: unknown) => {
      // Not a dead end: "Resend sign-in email" on the panel issues a new one.
      console.error(`WELCOME_EMAIL_FAILED for incoming it_admin ${incomingId}:`, errorMessage(err))
    })

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_successor_added',
    description: `Replacement IT Administrator ${input.email} (${incomingId}) added; the handover ends when they set their own password`,
  })

  return created
}

/** A new temporary password for a successor who lost or let the first one expire. */
export async function resendSuccessorSignIn(actorId: string) {
  const handover = await openHandoverOf(actorId, { allowStandin: true })
  if (!handover.successor_id) throw coded('No replacement has been added yet.', 'NO_SUCCESSOR')

  const { data: successor, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, must_change_password')
    .eq('user_id', handover.successor_id)
    .maybeSingle()
  if (error) throw error
  if (!successor) throw coded('The replacement account was not found.', 'NO_SUCCESSOR')
  if (!successor.must_change_password) {
    throw coded('The replacement has already set their own password.', 'SUCCESSOR_CONFIRMED')
  }

  const password = generateSecurePassword()
  const { error: authError } = await supabase.auth.admin.updateUserById(successor.user_id, { password })
  if (authError) throw new Error(`Could not issue a new password: ${authError.message}`)
  // A fresh 7 days for the new temporary password (TEMP_PASSWORD_TTL_DAYS). The
  // expiry trigger only stamps it when must_change_password turns on; while it
  // stays on, a value written here is kept.
  const expires = new Date(Date.now() + TEMP_PASSWORD_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const { error: stampErr } = await supabase.from('users')
    .update({ temp_password_expires_at: expires }).eq('user_id', successor.user_id)
  if (stampErr) throw stampErr

  await sendWelcomeEmail({ to: successor.email, firstName: successor.first_name ?? null, role: 'it_admin', password })

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_successor_reissued',
    description: `New sign-in email sent to replacement IT Administrator ${successor.email}`,
  })
}

/** Archive an unconfirmed successor so a different one can be added. */
export async function replaceSuccessor(actorId: string) {
  const handover = await openHandoverOf(actorId, { allowStandin: true })
  if (!handover.successor_id) throw coded('No replacement has been added yet.', 'NO_SUCCESSOR')
  await archiveUnconfirmedSuccessor(handover.successor_id, actorId)
  await ITAdminModel.updateHandover(handover.handover_id, { successor_id: null, successor_added_at: null })
}

/**
 * Stop the handover before anyone confirmed: the IT Administrator keeps the
 * role. The IT Administrator may cancel any of theirs (an emergency takeover is
 * how they say "I'm still here"); the General Manager may withdraw an emergency
 * takeover they started, during its waiting period.
 */
export async function cancelHandover(actorId: string) {
  const handover = await openHandoverOf(actorId, { allowStandin: true })
  const byOutgoing = handover.outgoing_id === actorId
  if (!byOutgoing && !isEmergency(handover)) {
    throw coded('Only the IT Administrator can cancel their handover.', 'NOT_OUTGOING')
  }
  if (handover.standin_activated_at) {
    throw coded('The General Manager has already taken over; the handover ends when the new IT Administrator sets their password.', 'STANDIN_ACTIVE')
  }
  if (handover.successor_id) await archiveUnconfirmedSuccessor(handover.successor_id, actorId)

  await ITAdminModel.updateHandover(handover.handover_id, { cancelled_at: new Date().toISOString() })
  const { error } = await supabase.from('users').update({ render_ends_at: null }).eq('user_id', handover.outgoing_id)
  if (error) throw error
  invalidateUserPermissions(handover.outgoing_id)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_handover_cancelled',
    description: isEmergency(handover)
      ? `Emergency takeover cancelled by the ${byOutgoing ? 'IT Administrator' : 'General Manager'}; the role stays with the current IT Administrator`
      : 'IT Administrator handover cancelled; the role stays with the current IT Administrator',
  })

  // The other side of an emergency takeover hears that it stopped.
  if (isEmergency(handover)) {
    const other = byOutgoing ? handover.created_by : handover.outgoing_id
    if (other) {
      void notifyHandover([other], 'IT Administrator takeover cancelled',
        byOutgoing
          ? 'The IT Administrator answered and cancelled the takeover. They keep the role.'
          : 'The General Manager withdrew the takeover request. You keep the role.',
        byOutgoing ? GM_DASHBOARD : '/it_admin/dashboard')
    }
  }
}

/**
 * Immediate revocation (2026-12-01): the General Manager cuts the IT
 * Administrator off NOW, e.g. on dismissal or a suspected compromised account.
 * Google Workspace super admins and Microsoft Entra Global Admins can suspend
 * each other instantly; NIST SP 800-53 PS-4 and ISO 27001 A.5.18 expect access
 * removed at termination. The emergency takeover's 3-day wait stays for an IT
 * Administrator who simply can't be reached.
 *
 * The General Manager confirms with their own password first (requirePassword
 * on the route), so a stolen General Manager session alone cannot lock the IT
 * Administrator out. The IT
 * Administrator is suspended (deactivated, not archived) so a mistake can be
 * undone with restoreRevokedItAdmin; every Company Administrator is told.
 */
export async function revokeItAdminNow(input: { reason: string }, actorId: string) {
  const gm = await findActiveGm()
  if (!gm || gm.user_id !== actorId) throw coded('Only the General Manager can deactivate the IT Administrator.', 'NOT_GM')

  // The IT Administrator to cut off: the one an open (not yet taken over)
  // handover is about, or the seat holder.
  const open = await ITAdminModel.findOpenHandover()
  if (open?.standin_activated_at) {
    throw coded('You already hold the IT Administrator role. There is nobody left to deactivate.', 'STANDIN_ACTIVE')
  }
  const target = open
    ? (await supabase.from('users').select('user_id, email, first_name, last_name, status')
        .eq('user_id', open.outgoing_id).maybeSingle()).data
    : await ITAdminModel.findSeatForTakeover()
  if (!target) {
    throw coded('There is no IT Administrator to deactivate. Add the new IT Administrator instead.', 'SEAT_EMPTY')
  }

  let handover: ITAdminHandover | null
  try {
    handover = await ITAdminModel.revokeSeatNow(target.user_id, gm.user_id, input.reason)
  } catch (err) {
    const msg = (err as Error).message
    if (msg === 'STANDIN_ACTIVE') throw coded('You already hold the IT Administrator role.', 'STANDIN_ACTIVE')
    if (msg === 'HANDOVER_OPEN') throw rpcRefusal('HANDOVER_OPEN')!
    throw err
  }
  if (!handover) throw coded('The IT Administrator changed meanwhile. Reload and try again.', 'SEAT_CHANGED')

  // Signed out everywhere and login banned (staff sign in with a password only).
  await signOutAndBan(target.user_id).catch((err) => logSystem({
    log_level: 'error', event_type: 'auth_event', source: 'it-admin.service',
    message:   `IT Administrator ${target.email} deactivated, but ending their sign-in failed: ${errorMessage(err)}`,
  }))
  invalidateStandinCache()
  invalidateUserPermissions(target.user_id)
  invalidateUserPermissions(gm.user_id)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_deactivated_by_gm',
    description: `General Manager ${personName(gm)} deactivated IT Administrator ${target.email} (${target.user_id}) immediately and now stands in as IT Administrator. Reason: ${input.reason}`,
  })

  void sendItAdminRevokedEmail({ to: target.email, firstName: target.first_name ?? null, gmName: personName(gm), reason: input.reason })
    .catch((err: unknown) => logSystem({
      log_level: 'error', event_type: 'auth_event', source: 'it-admin.service',
      message:   `IT Administrator deactivated email failed for ${target.email}: ${errorMessage(err)}`,
    }))
  const admins = await notificationModel.resolveUserIdsByRoles(['admin']).catch(() => [] as string[])
  void notifyHandover(admins, 'IT Administrator deactivated',
    `${personName(gm)} (General Manager) deactivated ${personName(target)} (IT Administrator) and is standing in until a new IT Administrator starts. Reason: ${input.reason}`,
    '/admin/dashboard')
  return { handover }
}

/**
 * Undo a revocation (2026-12-01): only while the General Manager still stands
 * in and nobody has confirmed as the new IT Administrator. The suspended IT
 * Administrator is reactivated as the seat holder, an unconfirmed replacement
 * is archived, and the handover is cancelled. They sign in with their password.
 */
export async function restoreRevokedItAdmin(actorId: string) {
  const gm = await findActiveGm()
  if (!gm || gm.user_id !== actorId) throw coded('Only the General Manager can activate the IT Administrator.', 'NOT_GM')
  const handover = await ITAdminModel.findOpenHandover()
  const outgoing = handover?.standin_activated_at
    ? (await supabase.from('users').select('user_id, email, first_name, last_name, status')
        .eq('user_id', handover.outgoing_id).maybeSingle()).data
    : null
  if (!handover || !outgoing || outgoing.status !== 'deactivated') {
    throw coded('There is no IT Administrator you deactivated to activate.', 'NOT_REVOKED')
  }

  // The replacement goes first: only one IT Administrator may be active.
  if (handover.successor_id) await archiveUnconfirmedSuccessor(handover.successor_id, actorId)
  await activateUserWithUnban(outgoing.user_id, 'it_admin', 'it_admin_activated', 'IT Administrator', actorId)
  await ITAdminModel.updateHandover(handover.handover_id, { cancelled_at: new Date().toISOString() })
  invalidateStandinCache()
  invalidateUserPermissions(outgoing.user_id)
  invalidateUserPermissions(gm.user_id)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_activated_by_gm',
    description: `General Manager ${personName(gm)} activated IT Administrator ${outgoing.email} (${outgoing.user_id}); they hold the role again`,
  })
  void notifyHandover([outgoing.user_id], 'Your IT Administrator account is active again',
    `${personName(gm)} (General Manager) activated your account. Sign in with your password as before.`,
    '/it_admin/dashboard')
  const admins = await notificationModel.resolveUserIdsByRoles(['admin']).catch(() => [] as string[])
  void notifyHandover(admins, 'IT Administrator activated',
    `${personName(gm)} (General Manager) activated ${personName(outgoing)} as IT Administrator.`,
    '/admin/dashboard')
}

async function archiveUnconfirmedSuccessor(successorId: string, actorId: string) {
  const { data } = await supabase.from('users').select('must_change_password').eq('user_id', successorId).maybeSingle()
  if (data && !data.must_change_password) {
    throw coded('The replacement has already set their own password.', 'SUCCESSOR_CONFIRMED')
  }
  await archiveAccount(successorId)
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_archived',
    description: `Unconfirmed replacement IT Administrator ${successorId} archived`,
  })
}

/** Archive: status archived, signed out everywhere, login banned, passkeys ended. */
async function archiveAccount(userId: string) {
  await ITAdminModel.remove(userId)
  await banArchivedAuthUser(userId)
  await WebauthnModel.revokeAllForUser(userId, null, 'Account archived').catch((err) =>
    console.error('[it-admin] passkey revoke failed', userId, err),
  )
  invalidateUserPermissions(userId)
}

/**
 * Step 3, called when an IT Admin sets their own password (first sign-in or the
 * emailed-code reset). If they are the pending successor of the open handover,
 * the handover closes and they hold the role. The outgoing IT Admin keeps their
 * access until their render date (step 4 above), unless the handover was an
 * emergency takeover, they were deactivated, or the date has already passed:
 * then they are archived now. A no-op for anyone else.
 * Never throws: the password change itself has already succeeded.
 */
export async function completeHandoverOnConfirm(userId: string): Promise<void> {
  try {
    // Read before the RPC closes it: whether this was a normal resignation.
    const handover = await ITAdminModel.findOpenHandover()
    const { data: outgoingId, error } = await supabase.rpc('complete_it_admin_handover', { p_successor_id: userId })
    if (error) throw error
    if (!outgoingId) return
    // The stand-in (if one took over) loses the IT Administrator powers now.
    invalidateStandinCache()

    const { data: outgoing } = await supabase.from('users')
      .select('user_id, email, first_name, last_name, status, render_ends_at')
      .eq('user_id', outgoingId as string).maybeSingle()
    const { data: incoming } = await supabase.from('users')
      .select('first_name, last_name, email').eq('user_id', userId).maybeSingle()

    const keepsAccess = !!outgoing
      && outgoing.status === 'active'
      && !!outgoing.render_ends_at
      && new Date(outgoing.render_ends_at).getTime() > Date.now()
      && !!handover && handover.outgoing_id === outgoingId
      && !isEmergency(handover)
      && !handover.standin_activated_at

    if (!keepsAccess) {
      // Already archived when a stand-in took over on day 30; archiving again is harmless.
      await archiveAccount(outgoingId as string)
    } else {
      invalidateUserPermissions(outgoingId as string)
      const until = formatManilaTimestamp(outgoing!.render_ends_at as string)
      void notifyHandover([outgoingId as string], 'Your replacement has taken over',
        `${incoming ? personName(incoming) : 'Your replacement'} set their password and is now the IT Administrator. You keep your access until ${until} to help them settle in; choose Finish Handover on your dashboard to leave sooner.`,
        '/it_admin/dashboard')
    }

    // The new IT Admin inherits an honest reset queue.
    await ResetModel.expireStale().catch(() => {})
    await ResetModel.expireStaleOtps().catch(() => {})

    logEvent({
      user_id:     userId,
      log_type:    'user_management',
      action:      'it_admin_handover_completed',
      description: keepsAccess
        ? `IT Administrator handover completed: ${userId} set their password and holds the role; the previous IT Administrator ${outgoingId} keeps access until ${outgoing!.render_ends_at}`
        : `IT Administrator handover completed: ${userId} set their password and holds the role; the previous IT Administrator ${outgoingId} was archived`,
    })
  } catch (err) {
    console.error('[it-admin] completing the handover failed; the render scheduler retries', userId, err)
  }
}

/**
 * Active IT Admins still serving a render whose handover is already over (their
 * replacement confirmed). Excludes the outgoing IT Admin of a handover still
 * open: they stay until someone confirms or the General Manager takes over.
 */
async function findRenderingPredecessors() {
  const open = await ITAdminModel.findOpenHandover()
  const { data, error } = await supabase.from('users')
    .select('user_id, email, first_name, last_name, render_ends_at')
    .eq('role', 'it_admin')
    .eq('status', 'active')
    .not('render_ends_at', 'is', null)
  if (error) throw error
  return (data ?? []).filter((u) => u.user_id !== open?.outgoing_id)
}

/**
 * Render scheduler: the previous IT Admin's render date has come, so their
 * account closes (archived, signed out). Returns how many were archived.
 */
export async function archiveFinishedRenders(): Promise<number> {
  const due = (await findRenderingPredecessors())
    .filter((u) => new Date(u.render_ends_at as string).getTime() <= Date.now())
  for (const u of due) {
    await archiveAccount(u.user_id)
    logEvent({
      user_id:     null,
      log_type:    'user_management',
      action:      'it_admin_render_ended',
      description: `Render time ended for the previous IT Administrator ${u.email} (${u.user_id}); account archived`,
    })
  }
  return due.length
}

/**
 * Finish Handover: the previous IT Admin leaves before their render date. Their
 * account is archived and signed out now. Only once their replacement holds the
 * role (never the outgoing of a handover still open: that would leave nobody).
 */
export async function finishRender(actorId: string): Promise<void> {
  const mine = (await findRenderingPredecessors()).find((u) => u.user_id === actorId)
  if (!mine) {
    throw coded('You can finish only after your replacement has set their password.', 'NOT_RENDERING')
  }
  await archiveAccount(actorId)
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_render_finished',
    description: `The previous IT Administrator ${mine.email} finished their handover early (render was until ${mine.render_ends_at}); account archived`,
  })
}

/**
 * The IT Administrator who now holds the role ends a previous IT Admin's
 * access before their render date (e.g. they left early or no longer need it).
 */
export async function endPredecessorRender(targetId: string, actorId: string): Promise<void> {
  const seat = await ITAdminModel.findSeatHolders()
  if (!seat.some((s) => s.user_id === actorId)) {
    throw coded('Only the IT Administrator who holds the role can end a previous IT Administrator\'s access.', 'NOT_SEAT_HOLDER')
  }
  const target = (await findRenderingPredecessors()).find((u) => u.user_id === targetId)
  if (!target) throw coded('That account is not a previous IT Administrator with access left.', 'NOT_RENDERING')
  await archiveAccount(targetId)
  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'it_admin_render_ended_early',
    description: `Access of the previous IT Administrator ${target.email} (${targetId}) ended early by the current IT Administrator (render was until ${target.render_ends_at}); account archived`,
  })
}

/**
 * Safety net for the render scheduler: finish any handover whose successor has
 * already set their password but was not closed (e.g. the server stopped mid-way).
 * Returns how many it closed. Nothing ends on a timer any more.
 */
export async function completeMissedHandovers(): Promise<number> {
  const missed = await ITAdminModel.findConfirmedButOpen()
  for (const h of missed) await completeHandoverOnConfirm(h.successor_id)
  return missed.length
}
