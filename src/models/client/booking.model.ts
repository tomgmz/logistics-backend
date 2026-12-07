import { supabase } from '../../lib/supabase.js'
import type { GeofenceOutcome, StopProofPosition } from '../../lib/stop-geofence.js'
import type { PoolClient } from 'pg'
import { pool } from '../../lib/database.js'
import type { RejectionField } from '../../lib/rejection-fields.js'
import {
  CreateBookingInput,
  ResubmitBookingInput,
  BookingRevision,
  StoredStopsAndCargo,
  UpdateBookingInput,
  UpdateDestinationInput,
  BookingWithRelations,
  BookingDestination,
  BookingCargoItem,
  OpsAssignInput,
} from '../../types/client/booking.types.js'

export interface BookingListQuery {
  page:    number
  limit:   number
  status?: string | null
  search?: string | null
  /** Schedule-date window, inclusive, as YYYY-MM-DD (the list's "Select dates"). */
  dateFrom?: string | null
  dateTo?:   string | null
  /** Set for a client caller, so the page and its counts cover only their own bookings. */
  clientId?: string | null
  /** 'schedule': newest schedule date first (the client's Booking History). Default: newest created first. */
  order?: 'created' | 'schedule'
  /** The Order toggle: the list's own order, flipped. */
  reverse?: boolean
}

// Exported so the transaction-history model hydrates rows with exactly the same
// shape. The admin history renders the client's own detail components, so any
// column dropped here would blank a field on both pages at once.
//
// `fleet_return_at` is one of those: the driver app decides between "confirm the
// vehicle is back" and "delivery complete" from that column alone, and while it
// was missing here the screen re-read a null on every visit and offered the
// button again to a driver who had already pressed it.
//
// NOTE: this is a PostgREST select string, not SQL. It takes no comments —
// anything that is not a field name is parsed as one and the whole query fails.
export const BOOKING_WITH_RELATIONS_SELECT = `
  booking_id,
  client_id,
  origin,
  origin_longitude,
  origin_latitude,
  truck_type_needed,
  schedule_date,
  call_time,
  driver_call_time,
  driver_call_date,
  status,
  gm_status,
  gm_reviewed_at,
  ops_status,
  ops_assigned_at,
  blowbagets_check,
  driver_self_check_at,
  driver_self_check_name,
  driver_unfit_at,
  driver_unfit_name,
  rejection_reason,
  approval_remarks,
  cancelled_by,
  cancelled_at,
  client_closed_at,
  client_cancelled_at,
  client_cancel_reason,
  client_cancel_note,
  resubmission_count,
  rejection_fields,
  resubmitted_from,
  resubmitted_as,
  review_version,
  reference_number,
  estimated_delivery,
  required_volume_cbm,
  required_weight_kg,
  required_length_cm,
  required_net_weight_kg,
  stackable_required,
  non_stackable_cargo,
  cargo_density_kg_cbm,
  transaction_documents,
  pickup_proof_photo_url,
  pickup_proof_at,
  pickup_proof_latitude,
  pickup_proof_longitude,
  pickup_proof_accuracy_m,
  pickup_proof_distance_m,
  pickup_proof_override_reason,
  fleet_return_at,
  delivered_at,
  completion_confirmed_at,
  completion_confirmed_role,
  completion_auto,
  client_issue_note,
  client_issue_reported_at,
  client_issue_resolved_at,
  client_issue_resolution_note,
  paused_at,
  pause_reason,
  delayed_since,
  delay_minutes,
  delay_expected_at,
  delay_destination_id,
  delay_max_minutes,
  pickup_arrived_at,
  late_start_for,
  stopped_since,
  stopped_checked_at,
  no_location_since,
  no_location_checked_at,
  breakdown_reported_at,
  breakdown_kind,
  breakdown_report_id,
  breakdown_note,
  pauses:booking_pauses!booking_pauses_booking_id_fkey (
    expected_resume_date,
    expected_resume_call_time,
    resumed_at,
    resume_requested_at,
    resume_declined_at
  ),
  created_at,
  updated_at,
  clients (
    client_id,
    company_name,
    billing_address,
    users (
      first_name,
      last_name,
      email,
      phone
    )
  ),
  booking_destinations (
    destination_id,
    booking_id,
    delivery_id,
    address,
    sequence_order,
    status,
    delivered_at,
    proof_photo_url,
    proof_at,
    proof_latitude,
    proof_longitude,
    proof_accuracy_m,
    proof_distance_m,
    proof_override_reason,
    notes,
    latitude,
    longitude,
    created_at,
    booking_trip_stops ( status, sequence_order, booking_trips ( trip_number, status ) )
  ),
  booking_cargo_items (
    item_id,
    booking_id,
    destination_id,
    product_id,
    commodity_id,
    shc_id,
    ashc_id,
    commodity_text,
    product_text,
    shc_text,
    ashc_text,
    quantity,
    weight_kg,
    volume_cbm,
    length_cm,
    width_cm,
    height_cm,
    dimension_unit,
    notes,
    created_at,
    updated_at,
    products ( name, unit ),
    commodities ( name, category ),
    shc:handling_codes!booking_cargo_items_shc_id_fkey ( code, name, type ),
    ashc:handling_codes!booking_cargo_items_ashc_id_fkey ( code, name, type )
  ),
  truck_assignments (
    assignment_id,
    truck_id,
    assigned_at,
    trucks (
      plate_number,
      status,
      truck_models ( vehicle_type, name, image_url )
    )
  ),
  deliveries (
    is_vendor_supplied,
    vendor_vehicle_plate,
    vendor_vehicle_type
  ),
  driver_assignments (
    assignment_id,
    driver_id,
    crew_role,
    assigned_at,
    drivers (
      license_number,
      users (
        first_name,
        last_name
      )
    )
  )
`

async function countByStatus(clientId?: string | null): Promise<Record<string, number>> {
  const result = await pool.query<{ status: string; n: string }>(
    // A client's own cancel is status 'cancelled' too, but its own tab
    // ("Cancelled"); 'cancelled' alone is an 8338 rejection ("Rejected").
    `SELECT ${STATUS_KEY_SQL('bookings')} AS status, COUNT(*)::int AS n
       FROM bookings
       ${clientId ? 'WHERE client_id = $1' : ''}
      GROUP BY 1`,
    clientId ? [clientId] : [],
  )
  let all = 0
  const out: Record<string, number> = {}
  for (const row of result.rows) {
    const n = parseInt(row.n, 10) || 0
    out[row.status] = n
    all += n
  }
  out.all = all

  // "Delayed" is a flag on in-transit bookings, not a status: running late now
  // and not paused (a pause explains itself). Not part of "all".
  const delayed = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n
       FROM bookings
      WHERE ${DELAYED_NOW_SQL('bookings')}
        ${clientId ? 'AND client_id = $1' : ''}`,
    clientId ? [clientId] : [],
  )
  out.delayed = parseInt(delayed.rows[0]?.n ?? '0', 10) || 0

  const partly = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n
       FROM bookings
      WHERE ${PARTLY_FAILED_SQL('bookings')}
        ${clientId ? 'AND client_id = $1' : ''}`,
    clientId ? [clientId] : [],
  )
  out.partly_failed = parseInt(partly.rows[0]?.n ?? '0', 10) || 0
  return out
}

/**
 * The status a list tab counts a booking under: its own status, except that a
 * booking the client cancelled before approval is 'client_cancelled' (shown
 * as "Cancelled"); a plain 'cancelled' is an 8338 rejection ("Rejected").
 */
export const STATUS_KEY_SQL = (t: string) =>
  `CASE WHEN ${t}.status = 'cancelled' AND ${t}.client_cancelled_at IS NOT NULL THEN 'client_cancelled' ELSE ${t}.status::text END`

/**
 * "Partly failed" (user 2026-11-14): Delivered or Completed with at least one
 * drop-off failed, or (2026-12-06) at least one run (trip stop) failed: each
 * trip carries its own share of the load, so a failed run is goods that did
 * not arrive even when another run delivered to the same drop-off. A tag like
 * Delayed, not a status; a booking where NO drop-off was delivered is
 * status 'failed' instead.
 */
export const PARTLY_FAILED_SQL = (t: string) =>
  `${t}.status IN ('delivered', 'completed') AND (EXISTS (
     SELECT 1 FROM booking_destinations pf
      WHERE pf.booking_id = ${t}.booking_id AND pf.status = 'failed')
   OR EXISTS (
     SELECT 1 FROM booking_trip_stops pfs
       JOIN booking_trips pft ON pft.trip_id = pfs.trip_id
      WHERE pft.booking_id = ${t}.booking_id AND pfs.status = 'failed'))`

/** Flagged late for the pick-up by delay.scheduler (approved, assigned or in transit), and not paused. */

const DELAYED_NOW_SQL = (t: string) =>
  `${t}.status IN ('approved', 'assigned', 'in_transit') AND ${t}.delayed_since IS NOT NULL AND ${t}.paused_at IS NULL`

async function findAllPaginated(q: BookingListQuery): Promise<{ rows: BookingWithRelations[]; total: number }> {
  const page   = Math.max(1, q.page)
  const limit  = Math.min(Math.max(1, q.limit), 100)
  const offset = (page - 1) * limit

  const status = (q.status ?? 'all').trim().toLowerCase()
  const search = (q.search ?? '').trim()

  const params: unknown[] = []
  const where: string[]   = []

  // A client only ever lists and counts their own bookings. Pushed first so the
  // positional numbering below — which reads off params.length — stays correct
  // without touching the status, search, LIMIT or OFFSET placeholders.
  if (q.clientId) {
    params.push(q.clientId)
    where.push(`b.client_id = $${params.length}`)
  }

  if (status === 'delayed') {
    where.push(DELAYED_NOW_SQL('b'))
  } else if (status === 'partly_failed') {
    where.push(PARTLY_FAILED_SQL('b'))
  } else if (status === 'client_cancelled') {
    where.push(`b.status = 'cancelled' AND b.client_cancelled_at IS NOT NULL`)
  } else if (status === 'cancelled') {
    where.push(`b.status = 'cancelled' AND b.client_cancelled_at IS NULL`)
  } else if (status !== 'all') {
    params.push(status)
    where.push(`b.status = $${params.length}`)
  }

  // Only what the search box names: Booking Management's "Search reference,
  // company, pickup, drop-off or delayed"; the client's own history "Search
  // reference, pickup, drop-off or delayed" (every row there is their company).
  // Every word must be found in one of those, so "BK-0012 Makati" narrows
  // instead of failing. "delayed" / "late" also matches a delivery running late
  // right now: that is a flag, not a status, so no column holds the word.
  for (const word of search.split(/\s+/).filter(Boolean)) {
    params.push(`%${word.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`)
    const i = params.length
    const delayWord = /^(delay|late)/i.test(word)
    where.push(`(
      ${delayWord ? `(${DELAYED_NOW_SQL('b')}) OR` : ''}
      b.reference_number ILIKE $${i} ESCAPE '\\' OR
      ${q.clientId ? '' : `COALESCE(c.company_name, '') ILIKE $${i} ESCAPE '\\' OR`}
      b.origin ILIKE $${i} ESCAPE '\\' OR
      EXISTS (
        SELECT 1 FROM booking_destinations bd
        WHERE bd.booking_id = b.booking_id AND bd.address ILIKE $${i} ESCAPE '\\'
      )
    )`)
  }

  // Only a real calendar date gets through; anything else is ignored, not an error.
  const isoDate  = (v?: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null)
  const dateFrom = isoDate(q.dateFrom)
  const dateTo   = isoDate(q.dateTo)
  if (dateFrom) {
    params.push(dateFrom)
    where.push(`b.schedule_date::date >= $${params.length}::date`)
  }
  if (dateTo) {
    params.push(dateTo)
    where.push(`b.schedule_date::date <= $${params.length}::date`)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const countResult = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n
     FROM bookings b
     LEFT JOIN clients c ON c.client_id = b.client_id
     ${whereSql}`,
    params,
  )
  const total = parseInt(countResult.rows[0]?.n ?? '0', 10) || 0

  // Newest first, so a booking that just came in is on page 1 (under the
  // oldest-first order of 2026-10-22 it landed on the last page and looked
  // missing). The Pending filter is the approval queue and stays first in,
  // first out: the oldest waiting booking on top. That is also the General
  // Manager's whole view, which is forced to Pending. booking_id breaks
  // created_at ties so a row can't jump between pages.
  const baseOrder = q.order === 'schedule'
    ? 'b.schedule_date DESC NULLS LAST, b.booking_id DESC'
    : !q.clientId && status === 'pending'
    ? 'b.created_at ASC, b.booking_id ASC'
    : 'b.created_at DESC, b.booking_id DESC'
  // The Order toggle flips every key (NULLS LAST becomes NULLS FIRST).
  const orderSql  = !q.reverse ? baseOrder : baseOrder
    .replace(/\bDESC\b/g, '__A').replace(/\bASC\b/g, 'DESC').replace(/__A/g, 'ASC')
    .replace('NULLS LAST', 'NULLS FIRST')
  const limitIdx  = params.length + 1
  const offsetIdx = params.length + 2
  const idsResult = await pool.query<{ booking_id: string }>(
    `SELECT b.booking_id
     FROM bookings b
     LEFT JOIN clients c ON c.client_id = b.client_id
     ${whereSql}
     ORDER BY ${orderSql}
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    [...params, limit, offset],
  )

  const ids = idsResult.rows.map((r) => r.booking_id)
  if (ids.length === 0) return { rows: [], total }

  const { data, error } = await supabase
    .from('bookings')
    .select(BOOKING_WITH_RELATIONS_SELECT)
    .in('booking_id', ids)

  if (error) throw error

  const byId = new Map((data ?? []).map((row: any) => [row.booking_id as string, row]))
  const rows = ids.map((id) => byId.get(id)).filter(Boolean) as BookingWithRelations[]

  return { rows, total }
}

async function findAll(): Promise<BookingWithRelations[]> {
  const { data, error } = await supabase
    .from('bookings')
    .select(BOOKING_WITH_RELATIONS_SELECT)
    .order('created_at', { ascending: false })

  if (error) throw error
  return (data ?? []) as unknown as BookingWithRelations[]
}

async function findById(bookingId: string): Promise<BookingWithRelations | null> {
  const { data, error } = await supabase
    .from('bookings')
    .select(BOOKING_WITH_RELATIONS_SELECT)
    .eq('booking_id', bookingId)
    .maybeSingle()

  if (error) throw error
  const booking = (data ?? null) as unknown as BookingWithRelations | null
  if (booking) await attachResubmissionRefs(booking)
  return booking
}

/**
 * The reference numbers of the bookings this one is linked to by a
 * resubmission ("Resubmitted from BK-..." / "Resubmitted as BK-..."). One small
 * read, only for a booking that has such a link.
 */
async function attachResubmissionRefs(booking: BookingWithRelations): Promise<void> {
  const ids = [booking.resubmitted_from, booking.resubmitted_as].filter((v): v is string => !!v)
  if (ids.length === 0) return
  const { rows } = await pool.query<{ booking_id: string; reference_number: string | null }>(
    `SELECT booking_id, reference_number FROM bookings WHERE booking_id = ANY($1::uuid[])`,
    [ids],
  )
  const refOf = new Map(rows.map((r) => [r.booking_id, r.reference_number]))
  if (booking.resubmitted_from) booking.resubmitted_from_reference = refOf.get(booking.resubmitted_from) ?? null
  if (booking.resubmitted_as)   booking.resubmitted_as_reference   = refOf.get(booking.resubmitted_as) ?? null
}

async function findByClientId(clientId: string): Promise<BookingWithRelations[]> {
  const { data, error } = await supabase
    .from('bookings')
    .select(BOOKING_WITH_RELATIONS_SELECT)
    .eq('client_id', clientId)
    .order('created_at', { ascending: false })

  if (error) throw error
  return (data ?? []) as unknown as BookingWithRelations[]
}

async function findByDriverId(driverId: string): Promise<BookingWithRelations[]> {
  const { data, error } = await supabase
    .from('driver_assignments')
    .select(`
      assignment_id,
      assigned_at,
      crew_role,
      bookings (
        ${BOOKING_WITH_RELATIONS_SELECT}
      )
    `)
    .eq('driver_id', driverId)
    .order('assigned_at', { ascending: false })

  if (error) throw error

  // `my_crew_role` tells the driver app whether this driver runs the trip
  // ('lead') or rides along as the second driver ('second').
  return (data ?? [])
    .filter((row: any) => row.bookings)
    .map((row: any) => ({ ...row.bookings, my_crew_role: row.crew_role === 'second' ? 'second' : 'lead' })) as BookingWithRelations[]
}

/**
 * Whether the user behind `userId` is the driver assigned to this booking.
 * `driver_assignments.driver_id` points at `drivers`, so the check goes through
 * that table's `user_id` (the id carried in the access token).
 */
async function isDriverAssignedToBooking(bookingId: string, userId: string): Promise<boolean> {
  return (await driverCrewRole(bookingId, userId)) !== null
}

/**
 * Which seat this user holds on the booking: 'lead' (the main driver, who runs
 * the trip in the app), 'second' (the optional second driver, who can see it),
 * or null when they are not on it.
 */
async function driverCrewRole(bookingId: string, userId: string): Promise<'lead' | 'second' | null> {
  const { data, error } = await supabase
    .from('driver_assignments')
    .select('crew_role, drivers!inner ( user_id )')
    .eq('booking_id', bookingId)
    .eq('drivers.user_id', userId)
    .limit(1)

  if (error) throw error
  const role = (data ?? [])[0]?.crew_role
  if (!role) return null
  return role === 'second' ? 'second' : 'lead'
}

/**
 * Columns `POST /booking` is allowed to write, and the order they are bound in.
 *
 * Spelled out rather than derived from the input object: the request body has
 * already been stripped by zod, but an explicit list means a new column can
 * never be written by accident just because someone added a field to a schema.
 */
const BOOKING_INSERT_COLUMNS = [
  'client_id',
  'origin',
  'origin_longitude',
  'origin_latitude',
  'truck_type_needed',
  'schedule_date',
  'call_time',
  'required_volume_cbm',
  'required_weight_kg',
  'required_length_cm',
  'required_net_weight_kg',
  'stackable_required',
  'non_stackable_cargo',
  'transaction_documents',
  'idempotency_key',
] as const

const DESTINATION_INSERT_COLUMNS = [
  'booking_id',
  'address',
  'sequence_order',
  'notes',
  'latitude',
  'longitude',
] as const

const CARGO_INSERT_COLUMNS = [
  'booking_id',
  'destination_id',
  'commodity_id',
  'commodity_text',
  'product_id',
  'product_text',
  'shc_id',
  'shc_text',
  'ashc_id',
  'ashc_text',
  'quantity',
  'weight_kg',
  'volume_cbm',
  'length_cm',
  'width_cm',
  'height_cm',
  'dimension_unit',
  'notes',
] as const

/**
 * Build a multi-row `INSERT ... VALUES` placeholder list, e.g. two rows of three
 * columns become `($1,$2,$3),($4,$5,$6)`, alongside the flat parameter array.
 */
function bulkValues<T extends Record<string, unknown>>(
  rows:    T[],
  columns: readonly string[],
  start = 0,
): { sql: string; params: unknown[] } {
  const params: unknown[] = []
  const tuples = rows.map((row) => {
    const placeholders = columns.map((col) => {
      params.push(row[col] ?? null)
      return `$${start + params.length}`
    })
    return `(${placeholders.join(', ')})`
  })
  return { sql: tuples.join(', '), params }
}

/**
 * Create a booking, its drop-offs and its cargo as ONE transaction.
 *
 * This used to be three separate PostgREST calls. Nothing tied them together,
 * so a failure on the second or third — a constraint, a dropped connection —
 * left a committed `bookings` row with no destinations behind it: invisible to
 * the client, but sitting in the general manager's approval queue and counted in
 * the status tallies, with no way to action it and nothing downstream to catch
 * it. There is deliberately no DB-level "at least one destination" check to back
 * this up; inside one transaction the half-written state cannot exist in the
 * first place, and a deferred constraint trigger for it would only repeat the
 * work the transaction already does.
 *
 * It is also markedly faster: three PostgREST round trips collapse into one
 * transaction on the pooled connection.
 */
async function create(input: CreateBookingInput): Promise<BookingWithRelations | null> {
  const { destinations, cargo_items, ...bookingData } = input

  const client = await pool.connect()
  let bookingId: string

  try {
    await client.query('BEGIN')

    const bookingParams = BOOKING_INSERT_COLUMNS.map(
      (col) => (bookingData as Record<string, unknown>)[col] ?? null,
    )
    const bookingResult = await client.query<{ booking_id: string }>(
      `INSERT INTO bookings (${BOOKING_INSERT_COLUMNS.join(', ')})
       VALUES (${BOOKING_INSERT_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING booking_id`,
      bookingParams,
    )
    // No row back means this key has already created a booking: the caller is
    // retrying an attempt that in fact succeeded. Hand back the original rather
    // than a duplicate, and let the transaction close without writing children.
    if (bookingResult.rows.length === 0) {
      await client.query('ROLLBACK')
      const existing = await pool.query<{ booking_id: string }>(
        `SELECT booking_id FROM bookings WHERE idempotency_key = $1`,
        [(bookingData as Record<string, unknown>).idempotency_key],
      )
      return existing.rows[0] ? findById(existing.rows[0].booking_id) : null
    }

    bookingId = bookingResult.rows[0].booking_id

    // Drop-off id by the position the client gave it, so each cargo line can be
    // tied to the stop it is actually for. Keyed on `sequence_order` rather than
    // on the order rows come back in, which nothing guarantees.
    const destinationIdByOrder = new Map<number, string>()

    if (destinations.length > 0) {
      const rows = destinations.map((d) => ({ ...d, booking_id: bookingId }))
      const { sql, params } = bulkValues(rows, DESTINATION_INSERT_COLUMNS)
      const inserted = await client.query<{ destination_id: string; sequence_order: number }>(
        `INSERT INTO booking_destinations (${DESTINATION_INSERT_COLUMNS.join(', ')})
         VALUES ${sql}
         RETURNING destination_id, sequence_order`,
        params,
      )
      for (const row of inserted.rows) {
        destinationIdByOrder.set(Number(row.sequence_order), row.destination_id)
      }
    }

    if (cargo_items && cargo_items.length > 0) {
      const rows = cargo_items.map((item) => {
        const { dropoff_sequence_order, ...rest } = item as typeof item & {
          dropoff_sequence_order?: number
        }
        return {
          ...rest,
          booking_id:     bookingId,
          // Unmatched (or unspecified) simply stays against the booking as a
          // whole, which is how every cargo line behaved before this existed.
          destination_id: dropoff_sequence_order != null
            ? destinationIdByOrder.get(dropoff_sequence_order) ?? null
            : null,
        }
      })
      const { sql, params } = bulkValues(rows, CARGO_INSERT_COLUMNS)
      await client.query(
        `INSERT INTO booking_cargo_items (${CARGO_INSERT_COLUMNS.join(', ')}) VALUES ${sql}`,
        params,
      )
    }

    // The deferred `trg_max_destinations_per_booking` trigger fires here, inside
    // the transaction, so a booking over the drop-off cap rolls back whole.
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  return findById(bookingId)
}

type DbClient = PoolClient

/**
 * Replace a booking's drop-offs and cargo with a full new statement, inside the
 * caller's transaction (resubmit, editPending). The old ones go first; cargo
 * before destinations, because a cargo line points at its drop-off.
 */
async function restateStopsAndCargo(
  client: DbClient,
  bookingId: string,
  destinations: ResubmitBookingInput['destinations'],
  cargo_items: ResubmitBookingInput['cargo_items'],
): Promise<void> {
  await client.query(`DELETE FROM booking_cargo_items  WHERE booking_id = $1`, [bookingId])
  await client.query(`DELETE FROM booking_destinations WHERE booking_id = $1`, [bookingId])

  const destinationIdByOrder = new Map<number, string>()

  if (destinations.length > 0) {
    const rows = destinations.map((d) => ({ ...d, booking_id: bookingId }))
    const { sql, params: destParams } = bulkValues(rows, DESTINATION_INSERT_COLUMNS)
    const inserted = await client.query<{ destination_id: string; sequence_order: number }>(
      `INSERT INTO booking_destinations (${DESTINATION_INSERT_COLUMNS.join(', ')})
       VALUES ${sql}
       RETURNING destination_id, sequence_order`,
      destParams,
    )
    for (const row of inserted.rows) {
      destinationIdByOrder.set(Number(row.sequence_order), row.destination_id)
    }
  }

  if (cargo_items && cargo_items.length > 0) {
    const rows = cargo_items.map((item) => {
      const { dropoff_sequence_order, ...rest } = item as typeof item & {
        dropoff_sequence_order?: number
      }
      return {
        ...rest,
        booking_id:     bookingId,
        destination_id: dropoff_sequence_order != null
          ? destinationIdByOrder.get(dropoff_sequence_order) ?? null
          : null,
      }
    })
    const { sql, params: cargoParams } = bulkValues(rows, CARGO_INSERT_COLUMNS)
    await client.query(
      `INSERT INTO booking_cargo_items (${CARGO_INSERT_COLUMNS.join(', ')}) VALUES ${sql}`,
      cargoParams,
    )
  }
}

/**
 * The client changes a booking that still waits for the General Manager (user
 * 2026-11-27: editable until it is approved). Rewritten in place in one
 * transaction like `resubmit`, but it stays a plain pending request: no
 * booking_revisions row (no change history while pending, the user's call) and
 * no resubmission count. The row lock plus the guard mean an edit never lands
 * on a booking the General Manager decided a moment earlier, and a decision
 * waits for an edit already in flight. Returns null when the guard refused.
 */
async function editPending(
  bookingId: string,
  input: ResubmitBookingInput,
): Promise<BookingWithRelations | null> {
  const { destinations, cargo_items, ...bookingData } = input
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const locked = await client.query(
      `SELECT 1 FROM bookings
        WHERE booking_id = $1 AND status = 'pending' AND gm_status = 'pending'
          AND COALESCE(ops_status, 'pending') <> 'assigned'
        FOR UPDATE`,
      [bookingId],
    )
    if (locked.rowCount === 0) {
      await client.query('ROLLBACK')
      return null
    }
    const columns = BOOKING_INSERT_COLUMNS.filter(
      (col) => col !== 'client_id' && col !== 'idempotency_key',
    )
    const params = columns.map((col) => (bookingData as Record<string, unknown>)[col] ?? null)
    await client.query(
      `UPDATE bookings
          SET ${columns.map((col, i) => `${col} = $${i + 2}`).join(', ')},
              review_version = review_version + 1,
              updated_at = now()
        WHERE booking_id = $1`,
      [bookingId, ...params],
    )
    await restateStopsAndCargo(client, bookingId, destinations, cargo_items)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  return findById(bookingId)
}

/**
 * Resubmit a rejected booking as a NEW booking (user 2026-12-07): the rejected
 * one stays cancelled for good and points at the new one (resubmitted_as); the
 * new one points back (resubmitted_from), carries resubmission_count + 1 and
 * goes to the General Manager like any new booking. Industry: a closed order is
 * never reopened; a new one is made with reference to it (SAP "create with
 * reference", Lalamove / Grab "Rebook").
 *
 * ONE transaction, so there is never a new booking without its stops, or a
 * rejected booking marked resubmitted with nothing behind it. The rejected row
 * is locked and checked first; the unique index on resubmitted_from refuses a
 * second resubmission of the same booking even if the guard were passed twice.
 * booking_revisions keeps the rejected booking's snapshot (with the rejection
 * and the parts marked wrong) next to the new one's, on the NEW booking.
 * Returns null when the guard refused.
 */
async function resubmitAsNew(
  rejectedId: string,
  input: CreateBookingInput,
  resubmittedBy?: string | null,
): Promise<BookingWithRelations | null> {
  const { destinations, cargo_items, ...bookingData } = input
  const client = await pool.connect()
  let newId: string

  try {
    await client.query('BEGIN')

    const locked = await client.query<{ resubmission_count: number | null }>(
      `SELECT resubmission_count FROM bookings
        WHERE booking_id = $1 AND status = 'cancelled'
          AND client_closed_at IS NULL AND resubmitted_as IS NULL
          AND COALESCE(ops_status, 'pending') <> 'assigned'
          AND COALESCE(resubmission_count, 0) < 3   -- MAX_RESUBMISSIONS (lib/resubmission.ts)
        FOR UPDATE`,
      [rejectedId],
    )
    if (locked.rowCount === 0) {
      await client.query('ROLLBACK')
      return null
    }
    const count = Number(locked.rows[0].resubmission_count ?? 0) + 1

    const columns = BOOKING_INSERT_COLUMNS.filter((col) => col !== 'idempotency_key')
    const params  = columns.map((col) => (bookingData as Record<string, unknown>)[col] ?? null)
    const inserted = await client.query<{ booking_id: string }>(
      `INSERT INTO bookings (${columns.join(', ')}, resubmitted_from, resubmission_count)
       VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}, $${columns.length + 1}, $${columns.length + 2})
       RETURNING booking_id`,
      [...params, rejectedId, count],
    )
    newId = inserted.rows[0].booking_id

    await restateStopsAndCargo(client, newId, destinations, cargo_items)

    await client.query(
      `UPDATE bookings SET resubmitted_as = $2, updated_at = now() WHERE booking_id = $1`,
      [rejectedId, newId],
    )
    await client.query(
      `INSERT INTO booking_revisions (booking_id, revision_number, before_snapshot, after_snapshot, resubmitted_by)
       VALUES ($1, $2, booking_snapshot($3), booking_snapshot($1), $4)`,
      [newId, count, rejectedId, resubmittedBy ?? null],
    )

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    // Already resubmitted by a request that won the race (bookings_resubmitted_from_key).
    if ((err as { code?: string }).code === '23505') return null
    throw err
  } finally {
    client.release()
  }

  return findById(newId)
}

/**
 * A booking's own drop-offs and cargo lines, ready to be written to another
 * booking: a resubmission copies the parts the rejection did not mark wrong.
 * Cargo lines carry the sequence_order of their drop-off.
 */
async function findStopsAndCargo(bookingId: string): Promise<StoredStopsAndCargo> {
  const stops = await pool.query<{
    address: string; sequence_order: number; notes: string | null
    latitude: string | number | null; longitude: string | number | null
  }>(
    `SELECT address, sequence_order, notes, latitude, longitude
       FROM booking_destinations WHERE booking_id = $1 ORDER BY sequence_order`,
    [bookingId],
  )
  const cargo = await pool.query<Record<string, unknown> & { dropoff_sequence_order: number | null }>(
    `SELECT ${CARGO_INSERT_COLUMNS.filter((c) => c !== 'booking_id' && c !== 'destination_id').map((c) => `c.${c}`).join(', ')},
            d.sequence_order AS dropoff_sequence_order
       FROM booking_cargo_items c
       LEFT JOIN booking_destinations d ON d.destination_id = c.destination_id
      WHERE c.booking_id = $1
      ORDER BY c.created_at, c.item_id`,
    [bookingId],
  )
  const num = (v: unknown) => (v == null ? undefined : Number(v))
  return {
    destinations: stops.rows.map((d) => ({
      address:        d.address,
      sequence_order: Number(d.sequence_order),
      notes:          d.notes ?? undefined,
      latitude:       num(d.latitude),
      longitude:      num(d.longitude),
    })),
    cargo_items: cargo.rows.map(({ dropoff_sequence_order, ...c }) => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(c)) {
        if (v == null) continue
        out[k] = ['quantity', 'weight_kg', 'volume_cbm', 'length_cm', 'width_cm', 'height_cm'].includes(k) ? Number(v) : v
      }
      if (dropoff_sequence_order != null) out.dropoff_sequence_order = Number(dropoff_sequence_order)
      return out as StoredStopsAndCargo['cargo_items'][number]
    }),
  }
}

/**
 * Every resubmission of a booking, oldest first: the snapshot before the
 * client's corrections and the one they resubmitted (see resubmit above).
 */
async function findRevisions(bookingId: string): Promise<BookingRevision[]> {
  // A resubmission is a new booking, so the history of one booking is spread
  // over the chain it came from: walk resubmitted_from back to the first one.
  // (Rows from before 2026-12-07 sit on the same booking, which is in the chain.)
  const { rows } = await pool.query<Omit<BookingRevision, 'created_at'> & { booking_id: string; created_at: Date | string }>(
    `WITH RECURSIVE chain AS (
       SELECT booking_id, resubmitted_from, 0 AS depth FROM bookings WHERE booking_id = $1
       UNION ALL
       SELECT b.booking_id, b.resubmitted_from, c.depth + 1
         FROM bookings b JOIN chain c ON b.booking_id = c.resubmitted_from
        WHERE c.depth < 10
     )
     SELECT r.booking_id, r.revision_number, r.before_snapshot, r.after_snapshot, r.created_at,
            prev.reference_number AS before_reference, cur.reference_number AS after_reference
       FROM booking_revisions r
       JOIN chain ON chain.booking_id = r.booking_id
       JOIN bookings cur ON cur.booking_id = r.booking_id
       LEFT JOIN bookings prev ON prev.booking_id = cur.resubmitted_from
      ORDER BY r.revision_number, r.created_at`,
    [bookingId],
  )
  return rows.map((r) => ({
    revision_number:  r.revision_number,
    before_snapshot:  r.before_snapshot,
    after_snapshot:   r.after_snapshot,
    before_reference: r.before_reference,
    after_reference:  r.after_reference,
    created_at:       r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  }))
}

/**
 * The client's answer to a rejection when they do not want to correct it: the
 * booking stays cancelled, and is now closed to resubmission. Guarded the same
 * way as `resubmit`, so it cannot close a booking that was just resubmitted.
 */
async function closeByClient(bookingId: string): Promise<BookingWithRelations | null> {
  const { data, error } = await supabase
    .from('bookings')
    .update({ client_closed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('booking_id', bookingId)
    .eq('status', 'cancelled')
    .is('client_closed_at', null)
    .is('resubmitted_as', null)
    .select('booking_id')

  if (error) throw error
  if (!data || data.length === 0) return null
  return findById(bookingId)
}

/**
 * The client cancels their own booking before it is approved (user
 * 2026-12-07). One statement under the same guard as `update`/`editPending`
 * (still pending, undecided, nobody assigned), and it bumps review_version, so
 * an approval landing at the same moment gets a 409 instead of approving a
 * cancelled booking. cancelled_by is the client; client_cancelled_at is what
 * tells it apart from an 8338 rejection. Returns null when the guard refused.
 */
async function cancelPendingByClient(
  bookingId: string,
  opts: { userId: string | null; reason: string | null; note: string | null },
): Promise<BookingWithRelations | null> {
  const { rowCount } = await pool.query(
    `UPDATE bookings
        SET status = 'cancelled',
            cancelled_by = $2,
            cancelled_at = now(),
            client_cancelled_at = now(),
            client_cancel_reason = $3,
            client_cancel_note = $4,
            review_version = review_version + 1,
            updated_at = now()
      WHERE booking_id = $1 AND status = 'pending' AND gm_status = 'pending'
        AND COALESCE(ops_status, 'pending') <> 'assigned'`,
    [bookingId, opts.userId, opts.reason, opts.note],
  )
  if (!rowCount) return null
  return findById(bookingId)
}

/**
 * The client's field-by-field change to a booking still waiting for a decision.
 * One statement, so the change and the review_version bump land together and
 * only while the booking is still undecided (same guard as editPending).
 * Returns null when the guard refused.
 */
async function update(bookingId: string, input: UpdateBookingInput): Promise<BookingWithRelations | null> {
  const editable = new Set<string>(BOOKING_INSERT_COLUMNS.filter(
    (col) => col !== 'client_id' && col !== 'idempotency_key',
  ))
  const entries = Object.entries(input).filter(([col, value]) => editable.has(col) && value !== undefined)
  const { rowCount } = await pool.query(
    `UPDATE bookings
        SET ${entries.map(([col], i) => `${col} = $${i + 2}, `).join('')}
            review_version = review_version + 1,
            updated_at = now()
      WHERE booking_id = $1 AND status = 'pending' AND gm_status = 'pending'
        AND COALESCE(ops_status, 'pending') <> 'assigned'`,
    [bookingId, ...entries.map(([, value]) => value)],
  )
  if (rowCount === 0) return null
  return findById(bookingId)
}

async function updateStatus(bookingId: string, status: string): Promise<BookingWithRelations | null> {
  const { error } = await supabase
    .from('bookings')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('booking_id', bookingId)

  if (error) throw error
  return findById(bookingId)
}

/**
 * Cancel a booking and record WHO decided and why.
 *
 * The admin is a decision-maker in their own right, not a stand-in for the GM —
 * in a small operation they turn a booking down without the GM ever seeing it.
 * So their rejection is stamped on `cancelled_by`/`cancelled_at` rather than on
 * `gm_status`, which would misattribute it to a general manager who never
 * reviewed the booking.
 */
async function cancelBooking(
  bookingId: string,
  opts: { reason?: string | null; cancelledBy?: string | null },
): Promise<BookingWithRelations | null> {
  const { error } = await supabase
    .from('bookings')
    .update({
      status:           'cancelled',
      rejection_reason: opts.reason ?? null,
      cancelled_by:     opts.cancelledBy ?? null,
      cancelled_at:     new Date().toISOString(),
      updated_at:       new Date().toISOString(),
    })
    .eq('booking_id', bookingId)

  if (error) throw error
  return findById(bookingId)
}

/** An approver's decision on a booking that still waits for one. */
export type PendingDecision =
  | { by: 'gm';    outcome: 'approved'; remarks: string }
  | { by: 'gm';    outcome: 'rejected'; reason: string; fields: RejectionField[] }
  | { by: 'admin'; outcome: 'approved'; remarks: string }
  | { by: 'admin'; outcome: 'rejected'; reason: string | null; userId: string | null; fields: RejectionField[] }

/**
 * Why a decision was not applied: `stale` = the booking changed after the
 * approver's screen loaded it (the client edited it); `decided` = someone
 * already decided it (or it was assigned); `missing` = no such booking.
 */
export type DecideResult = 'applied' | 'stale' | 'decided' | 'missing'

/**
 * Apply a General Manager or Company Administrator decision in ONE statement,
 * only if the booking is still undecided AND still on the review_version the
 * approver's screen showed (optimistic concurrency, like ETag / If-Match).
 *
 * The screen lock keeps a second approver out while the booking is open, but it
 * lapses, fails open when its table is missing, and never holds back the client
 * (their edits pass writeSignal, not lockGuard); this is the guard that does. The status, the stage and the remarks change
 * together, so a decision can never land half-way or twice.
 */
async function decidePending(
  bookingId: string,
  expectedVersion: number,
  decision: PendingDecision,
): Promise<DecideResult> {
  let set: string
  let params: unknown[]
  if (decision.by === 'gm' && decision.outcome === 'approved') {
    set = `gm_status = 'approved', approval_remarks = $3, rejection_reason = NULL, rejection_fields = NULL, status = 'approved'`
    params = [decision.remarks]
  } else if (decision.by === 'gm' && decision.outcome === 'rejected') {
    set = `gm_status = 'rejected', rejection_reason = $3, rejection_fields = $4::text[], approval_remarks = NULL, status = 'cancelled'`
    params = [decision.reason, decision.fields]
  } else if (decision.outcome === 'approved') {
    // The Company Administrator on their own authority: the GM stage is closed
    // with it so the record reads consistently (see updateBookingStatusService).
    set = `status = 'approved', approval_remarks = $3, rejection_fields = NULL,
           gm_status = CASE WHEN gm_status = 'pending' THEN 'approved' ELSE gm_status END`
    params = [decision.remarks]
  } else {
    // A Company Administrator rejection is stamped on cancelled_by, never on
    // gm_status: the General Manager may never have seen it.
    set = `status = 'cancelled', rejection_reason = $3, cancelled_by = $4, cancelled_at = now(),
           rejection_fields = $5::text[]`
    params = [decision.reason, decision.userId, decision.fields]
  }
  const gmGuard = decision.by === 'gm' ? `AND gm_status = 'pending'` : ''

  const { rowCount } = await pool.query(
    `UPDATE bookings
        SET ${set},
            review_version = review_version + 1,
            updated_at = now()
      WHERE booking_id = $1 AND review_version = $2
        AND status = 'pending' ${gmGuard}
        AND COALESCE(ops_status, 'pending') <> 'assigned'`,
    [bookingId, expectedVersion, ...params],
  )
  if (rowCount && rowCount > 0) return 'applied'

  // Not applied: say why, from the row as it stands now.
  const { rows } = await pool.query<{
    status: string; gm_status: string | null; ops_status: string | null; review_version: number
  }>(
    `SELECT status::text AS status, gm_status::text AS gm_status, ops_status::text AS ops_status, review_version
       FROM bookings WHERE booking_id = $1`,
    [bookingId],
  )
  const row = rows[0]
  if (!row) return 'missing'
  const undecided = row.status === 'pending'
    && (decision.by !== 'gm' || row.gm_status === 'pending')
    && (row.ops_status ?? 'pending') !== 'assigned'
  return undecided ? 'stale' : 'decided'
}

/**
 * The driver finished the last drop-off. Starts the client's 3-day window.
 * Guarded on 'in_transit' so a retried call cannot restart the clock.
 */
async function markDelivered(bookingId: string): Promise<BookingWithRelations | null> {
  const now = new Date().toISOString()
  const { error } = await supabase
    .from('bookings')
    .update({ status: 'delivered', delivered_at: now, updated_at: now })
    .eq('booking_id', bookingId)
    .eq('status', 'in_transit')
  if (error) throw error
  return findById(bookingId)
}

/**
 * Every drop-off failed (stolen truck, accident, all refused): the delivery is
 * over and nothing arrived. 'failed' is final like 'cancelled': no client
 * confirmation, no auto-complete. Guarded on 'in_transit' like markDelivered.
 */
async function markFailed(bookingId: string): Promise<BookingWithRelations | null> {
  const now = new Date().toISOString()
  const { error } = await supabase
    .from('bookings')
    .update({ status: 'failed', updated_at: now })
    .eq('booking_id', bookingId)
    .eq('status', 'in_transit')
  if (error) throw error
  return findById(bookingId)
}

/**
 * Close a delivered booking. `by` is the client or staff member who confirmed;
 * null with `auto` is the 3-day auto-complete. Guarded on 'delivered', so two
 * confirmations racing each other complete it once and the loser gets false.
 */
async function markCompleted(
  bookingId: string,
  opts: { by: string | null; role: string | null; auto: boolean },
): Promise<boolean> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('bookings')
    .update({
      status:                    'completed',
      completion_confirmed_by:   opts.by,
      completion_confirmed_role: opts.role,
      completion_confirmed_at:   now,
      completion_auto:           opts.auto,
      updated_at:                now,
    })
    .eq('booking_id', bookingId)
    .eq('status', 'delivered')
    .select('booking_id')
  if (error) throw error
  return (data ?? []).length > 0
}

/** The client's report that the delivery is not right. Holds auto-completion. */
async function reportClientIssue(bookingId: string, note: string, by: string | null): Promise<BookingWithRelations | null> {
  const now = new Date().toISOString()
  const { error } = await supabase
    .from('bookings')
    .update({
      client_issue_note:        note,
      client_issue_reported_at: now,
      client_issue_reported_by: by,
      // A new report reopens a problem staff had marked resolved.
      client_issue_resolved_at: null,
      client_issue_resolved_by: null,
      client_issue_resolution_note: null,
      updated_at:               now,
    })
    .eq('booking_id', bookingId)
    .eq('status', 'delivered')
  if (error) throw error
  return findById(bookingId)
}

/**
 * Staff mark the client's reported problem resolved. The report stays on the
 * booking; the client gets a fresh 3 days from now to confirm, and a fresh
 * reminder. Guarded on an open report, so a double click resolves it once.
 */
async function resolveClientIssue(bookingId: string, by: string | null, note: string): Promise<boolean> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('bookings')
    .update({
      client_issue_resolved_at:    now,
      client_issue_resolved_by:    by,
      client_issue_resolution_note: note,
      completion_reminder_sent_at: null,
      updated_at:                  now,
    })
    .eq('booking_id', bookingId)
    .eq('status', 'delivered')
    .not('client_issue_reported_at', 'is', null)
    .is('client_issue_resolved_at', null)
    .select('booking_id')
  if (error) throw error
  return (data ?? []).length > 0
}

/**
 * Delivered bookings with no open problem — the auto-complete scheduler's queue.
 * `clock_from` is when the 3 days started: the delivery, or the moment staff
 * resolved a reported problem.
 */
async function findAwaitingCompletion(): Promise<Array<{
  booking_id: string; clock_from: string | null; completion_reminder_sent_at: string | null
}>> {
  const { data, error } = await supabase
    .from('bookings')
    .select('booking_id, delivered_at, client_issue_resolved_at, completion_reminder_sent_at')
    .eq('status', 'delivered')
    .or('client_issue_reported_at.is.null,client_issue_resolved_at.not.is.null')
  if (error) throw error
  return (data ?? []).map((r) => ({
    booking_id:                  r.booking_id,
    clock_from:                  r.client_issue_resolved_at ?? r.delivered_at ?? null,
    completion_reminder_sent_at: r.completion_reminder_sent_at ?? null,
  }))
}

async function markCompletionReminderSent(bookingId: string): Promise<void> {
  const { error } = await supabase
    .from('bookings')
    .update({ completion_reminder_sent_at: new Date().toISOString() })
    .eq('booking_id', bookingId)
  if (error) throw error
}

/**
 * Stamp who made a decision on the booking, the role they made it in, and when.
 * 'gm' is the approve/reject decision (General Manager, or the Company Admin on
 * their own authority); 'ops' is the driver-and-vehicle assignment. The role is
 * copied at write time so a later role change can't rewrite the record.
 * No actor (a scheduler, a script) means nothing to attribute: a no-op.
 *
 * Never throws. The decision itself is already committed by the time this
 * runs, and failing to label it must not turn a successful approval into an
 * error for the person who made it.
 */
async function recordDecision(bookingId: string, stage: 'gm' | 'ops', userId: string | null | undefined): Promise<void> {
  if (!userId) return
  try {
    const { data: actor, error: actorErr } = await supabase
      .from('users')
      .select('role')
      .eq('user_id', userId)
      .maybeSingle()
    if (actorErr) throw actorErr

    const now = new Date().toISOString()
    const fields = stage === 'gm'
      ? { gm_reviewed_by: userId, gm_reviewed_at: now, gm_reviewed_role: actor?.role ?? null }
      : { ops_assigned_by: userId, ops_assigned_at: now, ops_assigned_role: actor?.role ?? null }

    const { error } = await supabase.from('bookings').update(fields).eq('booking_id', bookingId)
    if (error) throw error
  } catch (err) {
    console.error('[booking] failed to record decision attribution', bookingId, stage, err)
  }
}

async function updateOpsStatus(
  bookingId: string,
  input: OpsAssignInput,
): Promise<BookingWithRelations | null> {
  const { error } = await supabase
    .from('bookings')
    .update({ ops_status: input.ops_status, updated_at: new Date().toISOString() })
    .eq('booking_id', bookingId)

  if (error) throw error
  return findById(bookingId)
}

/**
 * Record that a scheduled BLOWBAGETS re-check reminder went out for this booking,
 * so the scheduler never sends the same nudge twice (including across restarts).
 */
async function markFleetRecheckSent(
  bookingId: string,
  window: 'day_before' | 'day_of',
): Promise<void> {
  const column = window === 'day_of' ? 'fleet_recheck_day_of_at' : 'fleet_recheck_day_before_at'
  const { error } = await supabase
    .from('bookings')
    .update({ [column]: new Date().toISOString() })
    .eq('booking_id', bookingId)

  if (error) throw error
}

/**
 * The driver's call time, set by operations (`HH:MM`, PH time), or null to
 * follow the client's call time. Clears no reminder stamp: the stamp holds the
 * call instant it was sent for, so a new time simply stops matching it.
 */
async function setDriverCallTime(
  bookingId: string,
  driverCallTime: string | null,
  driverCallDate: string | null = null,
): Promise<void> {
  const { error } = await supabase
    .from('bookings')
    // A new call time is a new cycle for the Late start mark (late-start.scheduler).
    .update({
      driver_call_time: driverCallTime, driver_call_date: driverCallTime ? driverCallDate : null,
      late_start_for: null, late_start_reminded_at: null,
    })
    .eq('booking_id', bookingId)

  if (error) throw error
}

/** A call reminder (3 hours ahead = 'early', 1 hour ahead = 'final') went out for this call instant. */
async function markDriverCallReminded(bookingId: string, callAt: Date, stage: 'early' | 'final'): Promise<void> {
  const column = stage === 'early' ? 'driver_call_early_reminder_for' : 'driver_call_reminder_for'
  const { error } = await supabase
    .from('bookings')
    .update({ [column]: callAt.toISOString() })
    .eq('booking_id', bookingId)

  if (error) throw error
}

/**
 * Move the booking's delivery record to the stage the booking just reached.
 *
 * `deliveries.status` is a second copy of where the trip is up to, and only the
 * assignment screen used to write it — so a booking driven to completion from
 * the app left its delivery reading 'pending' forever. That is not cosmetic: the
 * assignment UI reads exactly this column to decide who is still out on a job,
 * so a driver whose delivery never closed silently disappears from the pool.
 *
 * Timestamps are stamped once and never overwritten, so a re-run (or a booking
 * completed twice) keeps the moment it first happened.
 */
async function settleDelivery(
  bookingId: string,
  status: 'in_transit' | 'delivered' | 'failed',
): Promise<void> {
  const now = new Date().toISOString()

  const { data, error: findError } = await supabase
    .from('deliveries')
    .select('delivery_id, pickup_time, delivery_time')
    .eq('booking_id', bookingId)

  if (findError) throw findError
  if (!data || data.length === 0) return

  for (const row of data as any[]) {
    const payload: Record<string, unknown> = { status, updated_at: now }
    if (status === 'in_transit' && !row.pickup_time) payload.pickup_time = now
    if (status === 'delivered'  && !row.delivery_time) payload.delivery_time = now

    const { error } = await supabase
      .from('deliveries')
      .update(payload)
      .eq('delivery_id', row.delivery_id)
    if (error) throw error
  }
}

/**
 * Delete a booking and the delivery record hanging off it.
 *
 * Most children of `bookings` cascade, but `deliveries.booking_id` is ON DELETE
 * NO ACTION, so a crewed booking could not be deleted at all — the foreign key
 * threw first and the caller's crew release never ran, stranding the driver on
 * 'assigned'. The delivery is cleared here first, then the booking. Every
 * other table that points at a delivery handles the delete itself (cascade or
 * set null).
 */
async function remove(bookingId: string): Promise<boolean> {
  const { data: deliveries, error: findError } = await supabase
    .from('deliveries')
    .select('delivery_id')
    .eq('booking_id', bookingId)

  if (findError) throw findError

  const deliveryIds = (deliveries ?? []).map((row: any) => row.delivery_id)

  if (deliveryIds.length > 0) {
    const { error: deliveryError } = await supabase
      .from('deliveries')
      .delete()
      .in('delivery_id', deliveryIds)
    if (deliveryError) throw deliveryError
  }

  const { error } = await supabase
    .from('bookings')
    .delete()
    .eq('booking_id', bookingId)

  if (error) throw error
  return true
}

/**
 * The client a booking belongs to, and nothing else.
 *
 * `findById` answers this too, but it drags the whole relations join with it.
 * The ownership checks on the light read paths — live position, route geometry —
 * need one column, and they run often enough for the difference to matter.
 */
/**
 * Whether this drivers row is on the booking's crew, as main or second driver.
 * The read-side twin of driverCrewRole, keyed by driver_id (what
 * attachDriverScope resolves) rather than user_id.
 */
async function isDriverIdOnBooking(bookingId: string, driverId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM driver_assignments WHERE booking_id = $1 AND driver_id = $2 LIMIT 1`,
    [bookingId, driverId],
  )
  return rows.length > 0
}

async function findBookingOwner(
  bookingId: string,
): Promise<{ booking_id: string; client_id: string } | null> {
  const { rows } = await pool.query<{ booking_id: string; client_id: string }>(
    `SELECT booking_id, client_id FROM bookings WHERE booking_id = $1`,
    [bookingId],
  )
  return rows[0] ?? null
}

/**
 * The booking a stop hangs off, and the client that booking belongs to.
 *
 * A stop is only ever addressed by its own id, so this is the one way to reach
 * the owner: whoever owns the booking owns its stops.
 */
async function findDestinationOwner(
  destinationId: string,
): Promise<{ destination_id: string; booking_id: string; client_id: string } | null> {
  const { rows } = await pool.query<{
    destination_id: string
    booking_id:     string
    client_id:      string
  }>(
    `SELECT d.destination_id, d.booking_id, b.client_id
       FROM booking_destinations d
       JOIN bookings b ON b.booking_id = d.booking_id
      WHERE d.destination_id = $1`,
    [destinationId],
  )
  return rows[0] ?? null
}

/**
 * Write a new stop order for one booking, as a single atomic permutation.
 *
 * Route optimisation runs after the booking exists now, so applying its result
 * means renumbering stops that already have numbers — and a permutation passes
 * through transiently duplicated positions (swapping 1 and 2 sets one of them to
 * a value the other still holds). `uq_booking_destination_sequence` is
 * DEFERRABLE for exactly this reason: the check is pushed to COMMIT, where it
 * sees the finished order rather than the half-applied one.
 *
 * Returns false if the booking's stops changed underneath us — an admin editing
 * the route while the optimiser was thinking — so the stale result is dropped
 * rather than overwriting a human's decision.
 */
async function resequenceDestinations(
  bookingId: string,
  order:     Array<{ destination_id: string; sequence_order: number }>,
): Promise<boolean> {
  if (order.length === 0) return false

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET CONSTRAINTS uq_booking_destination_sequence DEFERRED')

    let touched = 0
    for (const { destination_id, sequence_order } of order) {
      const res = await client.query(
        `UPDATE booking_destinations
            SET sequence_order = $1
          WHERE destination_id = $2 AND booking_id = $3`,
        [sequence_order, destination_id, bookingId],
      )
      touched += res.rowCount ?? 0
    }

    if (touched !== order.length) {
      await client.query('ROLLBACK')
      return false
    }

    await client.query('COMMIT')
    return true
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function findDestinationsByBookingId(bookingId: string): Promise<BookingDestination[]> {
  const { data, error } = await supabase
    .from('booking_destinations')
    .select('*')
    .eq('booking_id', bookingId)
    .order('sequence_order', { ascending: true })

  if (error) throw error
  return data ?? []
}

async function updateDestination(
  destinationId: string,
  input: UpdateDestinationInput,
): Promise<BookingDestination> {
  const { data, error } = await supabase
    .from('booking_destinations')
    .update(input)
    .eq('destination_id', destinationId)
    .select()
    .single()

  if (error) throw error
  return data
}

async function updateDestinationStatus(
  destinationId: string,
  status: string,
  proofPhotoUrl?: string | null,
  position?: StopProofPosition | null,
  fence?: GeofenceOutcome | null,
): Promise<BookingDestination> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('booking_destinations')
    .update({
      status,
      delivered_at: status === 'delivered' ? now : null,
      // Only touch the proof when one is supplied — an admin correcting a status
      // shouldn't wipe the driver's photo, or the position that came with it.
      ...(proofPhotoUrl ? { proof_photo_url: proofPhotoUrl, proof_at: now } : {}),
      ...(proofPhotoUrl ? proofPositionColumns('proof', position, fence) : {}),
    })
    .eq('destination_id', destinationId)
    .select()
    .single()

  if (error) throw error
  return data
}

/**
 * Record the driver's proof-of-pickup photo on the booking.
 *
 * First wins: both drivers can confirm the pickup (2026-11-21), and the
 * service's "already has a photo" check runs a few round trips before this
 * write. Two phones confirming in that gap would otherwise both write, and the
 * second would replace the first photo, time and position. Returns false when
 * a photo was already there, so the caller can skip its own audit entry.
 */
async function setPickupProof(
  bookingId: string,
  proofPhotoUrl: string | null,
  position?: StopProofPosition | null,
  fence?: GeofenceOutcome | null,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('bookings')
    .update({
      pickup_proof_photo_url: proofPhotoUrl,
      pickup_proof_at:        new Date().toISOString(),
      updated_at:             new Date().toISOString(),
      ...proofPositionColumns('pickup_proof', position, fence),
    })
    .eq('booking_id', bookingId)
    .is('pickup_proof_photo_url', null)
    .select('booking_id')

  if (error) throw error
  return (data?.length ?? 0) > 0
}

/**
 * Where the driver stood when they confirmed a stop, as columns.
 *
 * `bookings` and `booking_destinations` record the same five facts under
 * different prefixes, so the shape is built once here rather than spelled out
 * at each call site and drifting apart.
 */
function proofPositionColumns(
  prefix:   'proof' | 'pickup_proof',
  position?: StopProofPosition | null,
  fence?:    GeofenceOutcome | null,
): Record<string, unknown> {
  return {
    [`${prefix}_latitude`]:        position?.latitude  ?? null,
    [`${prefix}_longitude`]:       position?.longitude ?? null,
    [`${prefix}_accuracy_m`]:      position?.accuracy_m ?? null,
    [`${prefix}_distance_m`]:      fence?.distance_m ?? null,
    [`${prefix}_override_reason`]: fence?.override_reason ?? null,
  }
}

async function removeDestination(destinationId: string): Promise<boolean> {
  const { error } = await supabase
    .from('booking_destinations')
    .delete()
    .eq('destination_id', destinationId)

  if (error) throw error
  return true
}

async function findCargoItemsByBookingId(bookingId: string): Promise<BookingCargoItem[]> {
  const { data, error } = await supabase
    .from('booking_cargo_items')
    .select(`
      *,
      products ( name, unit ),
      commodities ( name, category ),
      shc:handling_codes!booking_cargo_items_shc_id_fkey ( code, name, type ),
      ashc:handling_codes!booking_cargo_items_ashc_id_fkey ( code, name, type )
    `)
    .eq('booking_id', bookingId)

  if (error) throw error
  return data ?? []
}

async function upsertCargoItem(
  bookingId: string,
  item: Partial<BookingCargoItem> & { item_id?: string },
): Promise<BookingCargoItem> {
  const payload = {
    booking_id:     bookingId,
    commodity_id:   item.commodity_id   ?? null,
    commodity_text: item.commodity_text ?? null,
    product_id:     item.product_id     ?? null,
    product_text:   item.product_text   ?? null,
    shc_id:         item.shc_id         ?? null,
    shc_text:       item.shc_text       ?? null,
    ashc_id:        item.ashc_id        ?? null,
    ashc_text:      item.ashc_text      ?? null,
    quantity:       item.quantity       ?? null,
    weight_kg:      item.weight_kg      ?? null,
    volume_cbm:     item.volume_cbm     ?? null,
    length_cm:      item.length_cm      ?? null,
    width_cm:       item.width_cm       ?? null,
    height_cm:      item.height_cm      ?? null,
    dimension_unit: item.dimension_unit ?? null,
    notes:          item.notes          ?? null,
    ...(item.item_id ? { item_id: item.item_id } : {}),
  }

  const { data, error } = await supabase
    .from('booking_cargo_items')
    .upsert(payload, { onConflict: 'item_id' })
    .select()
    .single()

  if (error) throw error
  return data
}

async function removeCargoItem(itemId: string): Promise<boolean> {
  const { error } = await supabase
    .from('booking_cargo_items')
    .delete()
    .eq('item_id', itemId)

  if (error) throw error
  return true
}

export const BookingModel = {
  // queries
  findAll,
  findAllPaginated,
  countByStatus,
  findById,
  findByClientId,
  findByDriverId,
  findBookingOwner,
  findDestinationOwner,
  isDriverIdOnBooking,
  isDriverAssignedToBooking,
  driverCrewRole,
  // booking mutations
  create,
  update,
  updateStatus,
  cancelBooking,
  resubmitAsNew,
  findStopsAndCargo,
  editPending,
  findRevisions,
  closeByClient,
  cancelPendingByClient,
  decidePending,
  updateOpsStatus,
  markFleetRecheckSent,
  setDriverCallTime,
  markDriverCallReminded,
  recordDecision,
  markDelivered,
  markFailed,
  resolveClientIssue,
  markCompleted,
  reportClientIssue,
  findAwaitingCompletion,
  markCompletionReminderSent,
  remove,
  settleDelivery,
  setPickupProof,
  // destination mutations
  findDestinationsByBookingId,
  resequenceDestinations,
  updateDestination,
  updateDestinationStatus,
  removeDestination,
  // cargo item mutations
  findCargoItemsByBookingId,
  upsertCargoItem,
  removeCargoItem,
}