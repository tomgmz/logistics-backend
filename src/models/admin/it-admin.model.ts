import { supabase } from '../../lib/supabase.js'
import { pool } from '../../lib/database.js'
import { createUserWithProfile } from '../../lib/user-provisioning.js'
import { CreateITAdminInput, ITAdminHandover, UpdateITAdminInput } from '../../types/it-admin.types.js'

async function findAll(excludeId?: string) {
  let query = supabase
    .from('users')
    .select('*')
    .eq('role', 'it_admin')
    .neq('status', 'archived')
    .order('last_name', { ascending: true })

  if (excludeId) query = query.neq('user_id', excludeId)

  const { data, error } = await query
  if (error) throw error
  return data
}

async function findById(userId: string) {
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .eq('user_id', userId)
    .eq('role', 'it_admin')
    .neq('status', 'archived')
    .maybeSingle()

  if (error) throw error
  return data
}

/**
 * Every ACTIVE IT Admin. Normally zero or one — `users_one_active_it_admin`
 * makes more than one impossible — but it returns a list rather than a single
 * row so a caller can tell "none" from "one" without a not-found error, and so a
 * pre-migration database with duplicates reads honestly instead of throwing.
 *
 * Deliberately not filtered through findAll(): that one hides archived rows and
 * excludes the caller, both of which would make it useless for counting.
 */
async function findActive() {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, last_name, status, render_ends_at')
    .eq('role', 'it_admin')
    .eq('status', 'active')

  if (error) throw error
  return data ?? []
}

/**
 * The seat holder: the active IT Admin who is NOT serving a render period.
 * `users_one_active_it_admin` allows at most one. A predecessor still rendering
 * is active too, but has already handed the role over.
 */
async function findSeatHolders() {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, last_name, status, render_ends_at')
    .eq('role', 'it_admin')
    .eq('status', 'active')
    .is('render_ends_at', null)

  if (error) throw error
  return data ?? []
}

/** The handover in progress (at most one), or null. */
async function findOpenHandover() {
  const { data, error } = await supabase
    .from('it_admin_handovers')
    .select('*')
    .is('ended_at', null)
    .is('cancelled_at', null)
    .maybeSingle()

  if (error) throw error
  return data as ITAdminHandover | null
}

/** Open handovers whose successor already set their own password (a missed completion). */
async function findConfirmedButOpen() {
  const { data, error } = await supabase
    .from('it_admin_handovers')
    .select('handover_id, successor_id, users!it_admin_handovers_successor_id_fkey!inner ( must_change_password, status )')
    .is('ended_at', null)
    .is('cancelled_at', null)
    .not('successor_id', 'is', null)
    .eq('users.must_change_password', false)
    .eq('users.status', 'active')

  if (error) throw error
  return (data ?? []) as unknown as { handover_id: string; successor_id: string }[]
}

async function updateHandover(handoverId: string, fields: Partial<ITAdminHandover>) {
  const { error } = await supabase.from('it_admin_handovers').update(fields).eq('handover_id', handoverId)
  if (error) throw error
}

async function create(userId: string, input: CreateITAdminInput) {
  await createUserWithProfile(userId, 'it_admin', {
    email:                input.email,
    first_name:           input.first_name,
    last_name:            input.last_name,
    middle_name:          input.middle_name ?? null,
    suffix:               input.suffix ?? null,
    phone:                input.phone ?? null,
    created_by:           input.created_by ?? null,
    must_change_password: true,
  })
  return findById(userId)
}

async function update(userId: string, input: UpdateITAdminInput) {
  const userFields: Record<string, any> = {}
  if (input.first_name  != undefined) userFields.first_name  = input.first_name
  if (input.last_name   != undefined) userFields.last_name   = input.last_name
  if (input.middle_name !== undefined) userFields.middle_name = input.middle_name
  if (input.suffix      !== undefined) userFields.suffix      = input.suffix
  if (input.phone       != undefined) userFields.phone       = input.phone
  if (input.email       != undefined) userFields.email       = input.email

  if (Object.keys(userFields).length > 0) {
    const { error } = await supabase.from('users').update(userFields).eq('user_id', userId)
    if (error) throw error
  }

  return findById(userId)
}

async function remove(userId: string) {
  const { data, error } = await supabase
    .from('users')
    .update({ status: 'archived' })
    .eq('user_id', userId)
    .select('user_id, status')

  if (error) throw error
  if (!data || data.length === 0) throw new Error(`No user found with ID: ${userId}`)
  return true
}

/**
 * The IT Administrator holding the seat for an emergency takeover: not archived,
 * not already rendering, whatever else their status (an active one who stopped
 * answering, a locked one, a deactivated one). Null when the seat is empty.
 */
async function findSeatForTakeover() {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, email, first_name, last_name, status, last_login_at')
    .eq('role', 'it_admin')
    .neq('status', 'archived')
    .is('render_ends_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data ?? null
}

/**
 * The General Manager starts an emergency handover on an IT Administrator who
 * can't be reached (2026-11-27). Same rows as start_it_admin_handover, in one
 * transaction, but it also takes a locked or deactivated IT Administrator and
 * records the General Manager as created_by and stand-in. Returns null when
 * the seat changed meanwhile; throws HANDOVER_OPEN when one is already open.
 */
async function startEmergencyHandover(outgoingId: string, gmId: string, reason: string, waitDays: number) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const seat = await client.query(
      `SELECT 1 FROM users
        WHERE user_id = $1 AND role = 'it_admin' AND status <> 'archived' AND render_ends_at IS NULL
        FOR UPDATE`,
      [outgoingId],
    )
    if (seat.rowCount === 0) { await client.query('ROLLBACK'); return null }
    const open = await client.query(`SELECT 1 FROM it_admin_handovers WHERE ended_at IS NULL AND cancelled_at IS NULL`)
    if ((open.rowCount ?? 0) > 0) { await client.query('ROLLBACK'); throw new Error('HANDOVER_OPEN') }
    await client.query(
      `UPDATE users SET render_ends_at = now() + make_interval(days => $2), updated_at = now() WHERE user_id = $1`,
      [outgoingId, waitDays],
    )
    const inserted = await client.query<ITAdminHandover>(
      `INSERT INTO it_admin_handovers (outgoing_id, reason, render_due_at, created_by, standin_id, standin_named_at)
       VALUES ($1, $2, now() + make_interval(days => $3), $4, $4, now())
       RETURNING *`,
      [outgoingId, reason, waitDays, gmId],
    )
    await client.query('COMMIT')
    return inserted.rows[0]
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    // The one-open-handover index, if two requests raced.
    if ((err as { code?: string })?.code === '23505') throw new Error('HANDOVER_OPEN')
    throw err
  } finally {
    client.release()
  }
}

/**
 * The General Manager revokes the IT Administrator NOW (2026-12-01): no
 * waiting period. In one transaction the IT Administrator's account is
 * deactivated (suspended, not archived, so it can be restored) and the General
 * Manager becomes the active stand-in.
 *
 * - A handover already open on that IT Administrator (their own resignation,
 *   or an emergency takeover still in its waiting period) is taken over at
 *   once: same row, stand-in activated now. Its successor, if any, stays.
 * - Otherwise a new handover row is opened, already taken over.
 *
 * Returns the outgoing IT Administrator's id and the handover, or null when the
 * IT Administrator changed meanwhile. Throws STANDIN_ACTIVE when the General
 * Manager already holds the role.
 */
async function revokeSeatNow(expectedOutgoingId: string, gmId: string, reason: string) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const open = await client.query<ITAdminHandover>(
      `SELECT * FROM it_admin_handovers WHERE ended_at IS NULL AND cancelled_at IS NULL FOR UPDATE`,
    )
    let handover: ITAdminHandover
    if ((open.rowCount ?? 0) > 0) {
      const h = open.rows[0]
      if (h.standin_activated_at) { await client.query('ROLLBACK'); throw new Error('STANDIN_ACTIVE') }
      if (h.outgoing_id !== expectedOutgoingId) { await client.query('ROLLBACK'); return null }
      const updated = await client.query<ITAdminHandover>(
        `UPDATE it_admin_handovers
            SET standin_id = $2, standin_named_at = now(), standin_activated_at = now(), render_due_at = now()
          WHERE handover_id = $1
          RETURNING *`,
        [h.handover_id, gmId],
      )
      handover = updated.rows[0]
    } else {
      const seat = await client.query(
        `SELECT 1 FROM users
          WHERE user_id = $1 AND role = 'it_admin' AND status <> 'archived' AND render_ends_at IS NULL
          FOR UPDATE`,
        [expectedOutgoingId],
      )
      if (seat.rowCount === 0) { await client.query('ROLLBACK'); return null }
      const inserted = await client.query<ITAdminHandover>(
        `INSERT INTO it_admin_handovers
           (outgoing_id, reason, render_due_at, created_by, standin_id, standin_named_at, standin_activated_at)
         VALUES ($1, $2, now(), $3, $3, now(), now())
         RETURNING *`,
        [expectedOutgoingId, reason, gmId],
      )
      handover = inserted.rows[0]
    }
    // Suspended, not archived: Restore brings the same account back.
    await client.query(
      `UPDATE users SET status = 'deactivated', render_ends_at = COALESCE(render_ends_at, now()), updated_at = now()
        WHERE user_id = $1 AND status <> 'archived'`,
      [expectedOutgoingId],
    )
    await client.query('COMMIT')
    return handover
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    if ((err as { code?: string })?.code === '23505') throw new Error('HANDOVER_OPEN')
    throw err
  } finally {
    client.release()
  }
}

/**
 * Bring an archived IT Administrator back as the replacement of the open
 * handover (2026-12-06): the same account, not a second one under the same
 * email (Microsoft Entra / Google Workspace / Okta restore a returning user's
 * identity). In one transaction the account turns active with a temporary
 * password to change (must_change_password; the expiry trigger stamps 7 days)
 * and becomes the handover's successor. `outgoingId` names the handover as
 * add_it_admin_successor does. Throws NO_OPEN_HANDOVER, SUCCESSOR_PENDING or
 * NOT_ARCHIVED.
 */
async function bringBackAsSuccessor(
  outgoingId: string,
  userId: string,
  details: { first_name: string; last_name: string; middle_name: string | null; suffix: string | null; phone: string | null },
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const open = await client.query<ITAdminHandover>(
      `SELECT * FROM it_admin_handovers
        WHERE outgoing_id = $1 AND ended_at IS NULL AND cancelled_at IS NULL
        FOR UPDATE`,
      [outgoingId],
    )
    if (!open.rowCount) { await client.query('ROLLBACK'); throw new Error('NO_OPEN_HANDOVER') }
    if (open.rows[0].successor_id) { await client.query('ROLLBACK'); throw new Error('SUCCESSOR_PENDING') }
    const back = await client.query(
      `UPDATE users
          SET status = 'active', must_change_password = true, render_ends_at = NULL,
              locked_until = NULL, failed_login_attempts = 0, lockup_count = 0,
              first_name = $2, last_name = $3, middle_name = $4, suffix = $5, phone = $6,
              updated_at = now()
        WHERE user_id = $1 AND role = 'it_admin' AND status = 'archived'
        RETURNING *`,
      [userId, details.first_name, details.last_name, details.middle_name, details.suffix, details.phone],
    )
    if (!back.rowCount) { await client.query('ROLLBACK'); throw new Error('NOT_ARCHIVED') }
    await client.query(
      `UPDATE it_admin_handovers SET successor_id = $2, successor_added_at = now() WHERE handover_id = $1`,
      [open.rows[0].handover_id, userId],
    )
    await client.query('COMMIT')
    return back.rows[0]
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** The account (any role, any status) that already uses this email, or null. */
async function findByEmail(email: string) {
  const { data, error } = await supabase
    .from('users')
    .select('user_id, role, status, first_name, last_name, middle_name, suffix, phone')
    // Exact (emails are stored lowercased); ilike would read "_" as a wildcard.
    .eq('email', email.trim().toLowerCase())
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data ?? null
}

export { bringBackAsSuccessor, findByEmail, findAll, findById, findActive, findSeatHolders, findOpenHandover, findConfirmedButOpen, updateHandover, create, update, remove, findSeatForTakeover, startEmergencyHandover, revokeSeatNow }