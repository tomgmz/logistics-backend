import { pool } from '../../lib/database.js'

/**
 * "Proof missing" on a drop-off (2026-11-27).
 *
 * A drop-off has no proof when one of its visits was recorded delivered without
 * a photo (the office's "Complete for the driver", or a driver whose photo never
 * arrived) and no Proof of Delivery is linked to it (non-archived; uploads count
 * at once since 2026-11-27, no review; an older rejected one does not count).
 *
 * Worked out from the rows every time, never stored: a photo the driver sends
 * later, an upload or an archive changes it at once, with nothing to keep in
 * step.
 */

export type DropoffProofState = 'missing' | null

/**
 * A Proof of Delivery / Pickup uploaded for one drop-off or run, shown on the
 * stop with who uploaded it and when (user 2026-12-02), as fleet systems show a
 * stop's proof files on the stop itself. `file_url` is an r2:// reference; the
 * response middleware turns it into a sealed link.
 */
export interface ProofDocument {
  document_id:      string
  file_url:         string
  file_name:        string
  uploaded_at:      string
  uploaded_by_name: string | null
  uploaded_by_role: string | null
}

export interface DropoffProofRow {
  destination_id: string
  sequence_order: number
  address:        string
  status:         string
  proof_state:    DropoffProofState
  documents:      ProofDocument[]
}

/** The proof documents counted by POD_SQL / POP_SQL, newest first, with the uploader. */
function proofDocumentsSql(match: string, type: 'proof_of_delivery' | 'proof_of_pickup'): string {
  return `
  COALESCE((
    SELECT json_agg(json_build_object(
             'document_id',      d.document_id,
             'file_url',         d.file_url,
             'file_name',        COALESCE(d.original_name, regexp_replace(d.file_url, '^.*/', '')),
             'uploaded_at',      d.uploaded_at,
             'uploaded_by_name', NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
             'uploaded_by_role', u.role
           ) ORDER BY d.uploaded_at DESC)
      FROM documents d
      LEFT JOIN users u ON u.user_id = d.uploaded_by
     WHERE ${match}
       AND d.document_type = '${type}'
       AND d.archived_at IS NULL
       AND d.status = 'approved'
  ), '[]'::json)`
}

const NO_PHOTO_SQL = `
  EXISTS (SELECT 1 FROM booking_trip_stops s
           WHERE s.destination_id = bd.destination_id
             AND s.status = 'delivered'
             AND s.proof_photo_url IS NULL)`

const POD_SQL = `
  EXISTS (SELECT 1 FROM documents d
           WHERE d.destination_id = bd.destination_id
             AND d.document_type = 'proof_of_delivery'
             AND d.archived_at IS NULL
             AND d.status = 'approved')`

/** Every drop-off of one booking, in route order, with its proof state. */
export async function findDropoffProof(bookingId: string): Promise<DropoffProofRow[]> {
  const { rows } = await pool.query<DropoffProofRow & { no_photo: boolean; has_pod: boolean }>(
    `SELECT bd.destination_id, bd.sequence_order, bd.address, bd.status,
            ${NO_PHOTO_SQL} AS no_photo,
            ${POD_SQL}      AS has_pod,
            ${proofDocumentsSql('d.destination_id = bd.destination_id', 'proof_of_delivery')} AS documents
       FROM booking_destinations bd
      WHERE bd.booking_id = $1::uuid
      ORDER BY bd.sequence_order ASC`,
    [bookingId],
  )
  return rows.map(({ no_photo, has_pod, ...r }) => ({
    ...r,
    proof_state: no_photo && !has_pod ? 'missing' : null,
  }))
}

/** The one drop-off of a booking, or null when it has none or several. */
export async function findOnlyDestination(bookingId: string): Promise<string | null> {
  const { rows } = await pool.query<{ destination_id: string }>(
    `SELECT destination_id FROM booking_destinations WHERE booking_id = $1::uuid LIMIT 2`,
    [bookingId],
  )
  return rows.length === 1 ? rows[0].destination_id : null
}

export async function destinationOnBooking(destinationId: string, bookingId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM booking_destinations WHERE destination_id = $1::uuid AND booking_id = $2::uuid`,
    [destinationId, bookingId],
  )
  return rows.length > 0
}

export interface ProofReminderRow {
  booking_id:        string
  destination_id:    string
  proof_reminded_at: string | null
}

/**
 * Drop-offs still without proof, delivered before `deliveredBefore` (the start
 * of today in Manila: the paper comes back with the truck, so the first
 * reminder is the next office morning). Cancelled bookings are left out.
 */
export async function findProofMissingForReminder(deliveredBefore: Date): Promise<ProofReminderRow[]> {
  const { rows } = await pool.query<ProofReminderRow>(
    `SELECT bd.booking_id, bd.destination_id, bd.proof_reminded_at
       FROM booking_destinations bd
       JOIN bookings b ON b.booking_id = bd.booking_id
      WHERE b.status NOT IN ('cancelled')
        AND EXISTS (SELECT 1 FROM booking_trip_stops s
                     WHERE s.destination_id = bd.destination_id
                       AND s.status = 'delivered'
                       AND s.proof_photo_url IS NULL
                       AND s.delivered_at < $1)
        AND NOT ${POD_SQL}`,
    [deliveredBefore.toISOString()],
  )
  return rows
}

/** Stamp the reminder, only where nobody stamped it since `since` (two servers, one notice). */
export async function stampProofReminded(destinationIds: string[], at: Date, since: Date): Promise<number> {
  if (destinationIds.length === 0) return 0
  const { rowCount } = await pool.query(
    `UPDATE booking_destinations
        SET proof_reminded_at = $2
      WHERE destination_id = ANY($1::uuid[])
        AND (proof_reminded_at IS NULL OR proof_reminded_at < $3)`,
    [destinationIds, at.toISOString(), since.toISOString()],
  )
  return rowCount ?? 0
}

/* ── Pickup (2026-12-01) ───────────────────────────────────────────────────
 * The same rule for a run's loading: a run recorded loaded without a photo
 * (the office's "Complete for the driver", or a driver's photo that never
 * arrived) and no Proof of Pickup linked to it (non-archived, approved) is
 * "Proof missing". Worked out from the rows every time, never stored.
 */

export type PickupProofState = 'missing' | null

export interface PickupProofRow {
  trip_id:     string
  trip_number: number
  /** True when the run has been loaded (picked up), with or without a photo. */
  picked_up:   boolean
  proof_state: PickupProofState
  documents:   ProofDocument[]
}

const POP_SQL = `
  EXISTS (SELECT 1 FROM documents d
           WHERE d.trip_id = t.trip_id
             AND d.document_type = 'proof_of_pickup'
             AND d.archived_at IS NULL
             AND d.status = 'approved')`

/** Every run of one booking (cancelled ones left out), in order, with its pickup proof state. */
export async function findPickupProof(bookingId: string): Promise<PickupProofRow[]> {
  const { rows } = await pool.query<{ trip_id: string; trip_number: number; picked_up: boolean; no_photo: boolean; has_pop: boolean; documents: ProofDocument[] }>(
    `SELECT t.trip_id, t.trip_number,
            t.pickup_proof_at IS NOT NULL                                      AS picked_up,
            (t.pickup_proof_at IS NOT NULL AND t.pickup_proof_photo_url IS NULL) AS no_photo,
            ${POP_SQL}                                                         AS has_pop,
            ${proofDocumentsSql('d.trip_id = t.trip_id', 'proof_of_pickup')}    AS documents
       FROM booking_trips t
      WHERE t.booking_id = $1::uuid AND t.status <> 'cancelled'
      ORDER BY t.trip_number ASC`,
    [bookingId],
  )
  return rows.map(({ no_photo, has_pop, ...r }) => ({
    ...r,
    proof_state: no_photo && !has_pop ? 'missing' : null,
  }))
}

/** The one (not cancelled) run of a booking, or null when it has none or several. */
export async function findOnlyTrip(bookingId: string): Promise<string | null> {
  const { rows } = await pool.query<{ trip_id: string }>(
    `SELECT trip_id FROM booking_trips WHERE booking_id = $1::uuid AND status <> 'cancelled' LIMIT 2`,
    [bookingId],
  )
  return rows.length === 1 ? rows[0].trip_id : null
}

export async function tripOnBooking(tripId: string, bookingId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM booking_trips WHERE trip_id = $1::uuid AND booking_id = $2::uuid AND status <> 'cancelled'`,
    [tripId, bookingId],
  )
  return rows.length > 0
}

export interface PickupReminderRow {
  booking_id:               string
  trip_id:                  string
  pickup_proof_reminded_at: string | null
}

/** Runs whose pickup still has no proof, loaded before `loadedBefore` (start of today in Manila). */
export async function findPickupProofMissingForReminder(loadedBefore: Date): Promise<PickupReminderRow[]> {
  const { rows } = await pool.query<PickupReminderRow>(
    `SELECT t.booking_id, t.trip_id, t.pickup_proof_reminded_at
       FROM booking_trips t
       JOIN bookings b ON b.booking_id = t.booking_id
      WHERE b.status NOT IN ('cancelled')
        AND t.status <> 'cancelled'
        AND t.pickup_proof_at IS NOT NULL
        AND t.pickup_proof_photo_url IS NULL
        AND t.pickup_proof_at < $1
        AND NOT ${POP_SQL}`,
    [loadedBefore.toISOString()],
  )
  return rows
}

/** Stamp the pickup reminder, only where nobody stamped it since `since`. */
export async function stampPickupProofReminded(tripIds: string[], at: Date, since: Date): Promise<number> {
  if (tripIds.length === 0) return 0
  const { rowCount } = await pool.query(
    `UPDATE booking_trips
        SET pickup_proof_reminded_at = $2
      WHERE trip_id = ANY($1::uuid[])
        AND (pickup_proof_reminded_at IS NULL OR pickup_proof_reminded_at < $3)`,
    [tripIds, at.toISOString(), since.toISOString()],
  )
  return rowCount ?? 0
}
