import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate'

import { pool } from '../../lib/database.js'
import { phDay } from '../../lib/ph-date.js'
import { CONTRACT_GRACE_DAYS } from '../../lib/contract-status.js'
import { FILE_REF_PREFIX, deleteFile, keyOf, openFile, putFileFromPath } from '../../lib/storage.js'
import { buildDataExportUrl, sendClientDataExportEmail } from '../../lib/mailer.js'
import { logSystem, logSystemError } from '../../lib/log-system.js'
import { findClientVisibleForBooking } from '../../models/admin/documents.model.js'

/**
 * The client's data export (user 2026-12-05).
 *
 * A contract ends → 7 days read-only → sign-in closes (lib/contract-status). On
 * the day sign-in closes this builds a zip of what the client could see in the
 * app and emails them a link that works without signing in, for 30 days.
 *
 * Industry practice it follows: Google Takeout (an emailed link to a prepared
 * archive, never an attachment), Salesforce's 30-day window after termination,
 * delivered as CSV. CSV opens in Excel and Google Sheets with no library.
 *
 * What goes in: only what the client already saw: their account, bookings,
 * drop-offs, cargo, stop times, support tickets and chats, messages, and the
 * delivery documents/photos the client view shows (CLIENT_VISIBLE_DOCUMENT_TYPES).
 * Never staff notes, geofence override reasons, internal records or staff names
 * in Chat Support ("8338 team").
 *
 * One export per client per contract end date (client_data_exports). The zip
 * sits in R2 under data_exports/ and is deleted when its link expires.
 */

export const DATA_EXPORT_LINK_DAYS = 30

/** A tick sends exports whose sign-in closed at most this many days ago (missed ticks, a deploy). Older ones are not sent out of the blue. */
const CATCH_UP_DAYS = 7
/** Tries per export before it is left for a person to look at. */
const MAX_ATTEMPTS = 5
/** Stored files past this total are listed, not packed (the zip format without Zip64 stops at 4 GB). */
const MAX_FILE_BYTES = 1.5 * 1024 ** 3

const DAY_MS = 86_400_000

// ── Small helpers ──────────────────────────────────────────────────────────

/** A timestamptz column as "YYYY-MM-DD HH:MM", Philippine time. */
const tz  = (col: string) => `to_char(${col} AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD HH24:MI')`
/** A `timestamp without time zone` column (stored as UTC) the same way. */
const utc = (col: string) => `to_char((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD HH24:MI')`

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
}

function readableDay(day: string): string {
  return new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))
}

/** A timestamp as "YYYY-MM-DD HH:MM", Philippine time (UTC+8, no DST), matching the SQL columns. */
function phStamp(at: string | Date | null | undefined): string {
  if (!at) return ''
  const ms = new Date(at).getTime()
  return Number.isNaN(ms) ? '' : new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')
}

function readableAt(at: Date): string {
  return new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeZone: 'Asia/Manila' }).format(at)
}

export function readableSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 ** 3)   return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/** "in_transit" → "In Transit". */
const label = (v: unknown) => typeof v === 'string'
  ? v.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  : v

/**
 * One CSV cell. A cell that starts with = + - @ (or a tab/CR) is prefixed with
 * an apostrophe so a spreadsheet shows it as text instead of running it as a
 * formula (OWASP "CSV injection"): message text and addresses are typed by people.
 */
function cell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let s = v instanceof Date ? v.toISOString() : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** A CSV file: UTF-8 with a BOM (so Excel reads accents and ñ), CRLF lines (RFC 4180). */
function csv(headers: string[], rows: unknown[][]): Uint8Array {
  const lines = [headers.map(cell).join(','), ...rows.map((r) => r.map(cell).join(','))]
  return new TextEncoder().encode('﻿' + lines.join('\r\n') + '\r\n')
}

/** A name that is safe inside a zip on Windows, macOS and Linux. */
function safeName(name: string, fallback = 'file'): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100)
  return cleaned || fallback
}

const DOC_LABELS: Record<string, string> = {
  transaction_document: 'Document',
  pickup_proof:         'Pickup photo',
  delivery_proof:       'Drop-off photo',
  proof_of_delivery:    'Proof of delivery',
  proof_of_pickup:      'Proof of pickup',
}

// ── What the client had ───────────────────────────────────────────────────

interface ClientRow {
  client_id:            string
  user_id:              string
  company_name:         string | null
  first_name:           string | null
  email:                string | null
  contract_valid_until: string
}

interface Sheet { name: string; headers: string[]; rows: unknown[][] }

interface StoredFile { ref: string; path: string }

interface Collected {
  sheets:   Sheet[]
  files:    StoredFile[]
  /** One line per stored file that could not be read, for the README. */
  notes:    string[]
}

async function q(sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  const { rows } = await pool.query(sql, params)
  return rows
}

const rowsOf = (rows: Record<string, unknown>[], cols: string[]) => rows.map((r) => cols.map((c) => r[c]))

/** Paths inside the zip, kept unique (two photos can share a name). */
function uniquePath(used: Set<string>, folder: string, name: string): string {
  const dot  = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext  = dot > 0 ? name.slice(dot) : ''
  let path = `${folder}/${name}`
  for (let i = 2; used.has(path.toLowerCase()); i++) path = `${folder}/${base} (${i})${ext}`
  used.add(path.toLowerCase())
  return path
}

async function collect(c: ClientRow): Promise<Collected> {
  const p1 = [c.client_id]
  const pu = [c.user_id]
  const usedPaths = new Set<string>()
  const files: StoredFile[] = []
  const attach = (ref: unknown, folder: string, name: string): string => {
    if (typeof ref !== 'string' || !ref.startsWith(FILE_REF_PREFIX)) return ''
    const path = uniquePath(usedPaths, folder, safeName(name))
    files.push({ ref, path })
    return path
  }

  const account = await q(`
    SELECT c.company_name, c.registered_name, c.billing_address, c.landline,
           u.first_name, u.middle_name, u.last_name, u.email, u.phone,
           to_char(c.contract_valid_until, 'YYYY-MM-DD') AS contract_valid_until,
           ${utc('c.created_at')} AS created_at
      FROM clients c JOIN users u ON u.user_id = c.user_id
     WHERE c.client_id = $1`, p1)

  const bookings = await q(`
    SELECT b.booking_id,
           COALESCE(b.reference_number, 'BK-' || left(b.booking_id::text, 8)) AS ref,
           b.status, to_char(b.schedule_date, 'YYYY-MM-DD') AS schedule_date,
           to_char(b.call_time, 'HH24:MI') AS call_time, b.origin, b.truck_type_needed,
           b.required_weight_kg, b.required_volume_cbm,
           (SELECT count(*) FROM booking_destinations d WHERE d.booking_id = b.booking_id) AS drop_offs,
           COALESCE(tr.plate_number, dl.vendor_vehicle_plate) AS plate,
           COALESCE(NULLIF(dr.names, ''), dl.vendor_driver_name) AS drivers,
           b.rejection_reason,
           ${utc('b.cancelled_at')} AS cancelled_at,
           ${tz('b.delivered_at')} AS delivered_at,
           ${tz('b.completion_confirmed_at')} AS completion_confirmed_at,
           CASE WHEN b.completion_confirmed_at IS NULL THEN NULL
                WHEN b.completion_auto THEN 'Automatically after 3 days' ELSE 'By you' END AS confirmed_how,
           b.client_issue_note, ${tz('b.client_issue_reported_at')} AS client_issue_reported_at,
           b.client_issue_resolution_note, ${tz('b.client_issue_resolved_at')} AS client_issue_resolved_at,
           ${utc('b.created_at')} AS created_at
      FROM bookings b
      LEFT JOIN LATERAL (
        SELECT t.plate_number FROM truck_assignments ta JOIN trucks t ON t.truck_id = ta.truck_id
         WHERE ta.booking_id = b.booking_id ORDER BY ta.assigned_at DESC LIMIT 1) tr ON true
      LEFT JOIN LATERAL (
        SELECT d.vendor_vehicle_plate, d.vendor_driver_name FROM deliveries d
         WHERE d.booking_id = b.booking_id ORDER BY d.created_at DESC LIMIT 1) dl ON true
      LEFT JOIN LATERAL (
        SELECT string_agg(concat_ws(' ', u.first_name, u.last_name), ' / ' ORDER BY da.crew_role) AS names
          FROM driver_assignments da JOIN drivers drv ON drv.driver_id = da.driver_id
          JOIN users u ON u.user_id = drv.user_id
         WHERE da.booking_id = b.booking_id) dr ON true
     WHERE b.client_id = $1
     ORDER BY b.schedule_date, b.created_at`, p1)

  const dropOffs = await q(`
    SELECT COALESCE(b.reference_number, 'BK-' || left(b.booking_id::text, 8)) AS ref,
           d.sequence_order, d.address, d.status, ${utc('d.delivered_at')} AS delivered_at,
           ${tz('d.proof_at')} AS proof_at, d.notes, d.latitude, d.longitude
      FROM booking_destinations d JOIN bookings b ON b.booking_id = d.booking_id
     WHERE b.client_id = $1
     ORDER BY b.schedule_date, b.created_at, d.sequence_order`, p1)

  const cargo = await q(`
    SELECT COALESCE(b.reference_number, 'BK-' || left(b.booking_id::text, 8)) AS ref,
           d.sequence_order, COALESCE(p.name, ci.product_text) AS product, p.unit,
           COALESCE(cm.name, ci.commodity_text) AS commodity,
           COALESCE(s.code, ci.shc_text) AS shc, COALESCE(a.code, ci.ashc_text) AS ashc,
           ci.quantity, ci.weight_kg, ci.volume_cbm, ci.length_cm, ci.width_cm, ci.height_cm,
           ci.dimension_unit, ci.notes
      FROM booking_cargo_items ci JOIN bookings b ON b.booking_id = ci.booking_id
      LEFT JOIN booking_destinations d ON d.destination_id = ci.destination_id
      LEFT JOIN products p        ON p.product_id = ci.product_id
      LEFT JOIN commodities cm    ON cm.commodity_id = ci.commodity_id
      LEFT JOIN handling_codes s  ON s.handling_code_id = ci.shc_id
      LEFT JOIN handling_codes a  ON a.handling_code_id = ci.ashc_id
     WHERE b.client_id = $1
     ORDER BY b.schedule_date, b.created_at, d.sequence_order NULLS FIRST, ci.created_at`, p1)

  const stopTimes = await q(`
    SELECT COALESCE(b.reference_number, 'BK-' || left(b.booking_id::text, 8)) AS ref,
           t.trip_number, d.sequence_order, m.stage, ${tz('m.at')} AS at,
           CASE WHEN m.source = 'staff' THEN 'Recorded by the office' ELSE 'Driver app' END AS recorded
      FROM stop_milestones m JOIN bookings b ON b.booking_id = m.booking_id
      LEFT JOIN booking_trips t       ON t.trip_id = m.trip_id
      LEFT JOIN booking_trip_stops ts ON ts.trip_stop_id = m.trip_stop_id
      LEFT JOIN booking_destinations d ON d.destination_id = ts.destination_id
     WHERE b.client_id = $1
     ORDER BY b.schedule_date, b.created_at, m.at`, p1)

  const tickets = await q(`
    SELECT t.ticket_number, t.subject, t.category, b.reference_number AS ref, t.status, t.message,
           ${tz('t.created_at')} AS created_at, ${tz('t.resolved_at')} AS resolved_at, t.resolution_note
      FROM support_tickets t LEFT JOIN bookings b ON b.booking_id = t.booking_id
     WHERE t.client_id = $1 ORDER BY t.created_at`, p1)

  const ticketReplies = await q(`
    SELECT t.ticket_number,
           CASE r.direction WHEN 'client' THEN 'You' WHEN 'staff' THEN '8338 team' ELSE 'Other' END AS who,
           r.from_name, r.body_text, ${tz('r.received_at')} AS received_at
      FROM support_ticket_replies r JOIN support_tickets t ON t.ticket_id = r.ticket_id
     WHERE t.client_id = $1 ORDER BY t.ticket_number, r.received_at`, p1)

  const chatSupport = await q(`
    SELECT sc.conversation_number, sc.title,
           CASE m.author WHEN 'client' THEN 'You' WHEN 'assistant' THEN 'Assistant'
                         WHEN 'staff' THEN '8338 team' ELSE 'System' END AS who,
           m.content, m.attachment_url, ${tz('m.created_at')} AS sent_at
      FROM support_messages m JOIN support_conversations sc ON sc.conversation_id = m.conversation_id
     WHERE sc.client_id = $1
     ORDER BY sc.conversation_number, m.created_at`, p1)

  const direct = await q(`
    SELECT concat_ws(' ', o.first_name, o.last_name) AS with_whom,
           CASE WHEN m.sender_id = $1 THEN 'You' ELSE concat_ws(' ', s.first_name, s.last_name) END AS sender,
           m.content, m.attachment_url, ${utc('m.sent_at')} AS sent_at
      FROM messages m JOIN conversations cv ON cv.conversation_id = m.conversation_id
      JOIN users o ON o.user_id = CASE WHEN cv.participant_a_id = $1 THEN cv.participant_b_id ELSE cv.participant_a_id END
      LEFT JOIN users s ON s.user_id = m.sender_id
     WHERE $1 IN (cv.participant_a_id, cv.participant_b_id)
       AND NOT (m.sender_id = $1 AND m.deleted_by_sender)
       AND NOT (m.receiver_id = $1 AND m.deleted_by_receiver)
     ORDER BY with_whom, m.sent_at`, pu)

  const group = await q(`
    SELECT g.name AS group_name,
           CASE WHEN gm.message_type = 'system' THEN 'System'
                WHEN gm.sender_id = $1 THEN 'You' ELSE concat_ws(' ', s.first_name, s.last_name) END AS sender,
           gm.content, gm.attachment_url, ${tz('gm.sent_at')} AS sent_at
      FROM group_messages gm JOIN group_conversations g ON g.group_id = gm.group_id
      JOIN group_members mem ON mem.group_id = g.group_id AND mem.user_id = $1 AND mem.status = 'accepted'
      LEFT JOIN users s ON s.user_id = gm.sender_id
     WHERE gm.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM group_message_hidden h WHERE h.message_id = gm.message_id AND h.user_id = $1)
     ORDER BY g.name, gm.sent_at`, pu)

  // Delivery documents and photos, exactly as the client's booking view lists them.
  const documents: unknown[][] = []
  for (const b of bookings) {
    const ref  = String(b.ref)
    const docs = await findClientVisibleForBooking(String(b.booking_id))
    for (const d of docs) {
      const kind = DOC_LABELS[d.doc_type] ?? 'Document'
      const path = attach(d.file_url, `files/bookings/${safeName(ref)}`, `${kind} - ${d.file_name}`)
      documents.push([ref, kind, d.detail, phStamp(d.uploaded_at), path || 'Not available'])
    }
  }

  // Message pictures go next to the sheets that list them.
  const withFile = (rows: Record<string, unknown>[], folder: string) =>
    rows.map((r) => ({
      ...r,
      file: attach(r.attachment_url, folder, `${String(r.sent_at ?? '').replace(/[: ]/g, '-')} - ${keyOf(String(r.attachment_url ?? '')).split('/').pop() ?? 'photo'}`),
    }))

  const sheets: Sheet[] = [
    { name: 'account.csv',
      headers: ['Company', 'Registered name', 'Billing address', 'Landline', 'First name', 'Middle name', 'Last name', 'Email', 'Phone', 'Contract valid until', 'Account created'],
      rows: rowsOf(account, ['company_name', 'registered_name', 'billing_address', 'landline', 'first_name', 'middle_name', 'last_name', 'email', 'phone', 'contract_valid_until', 'created_at']) },
    { name: 'bookings.csv',
      headers: ['Booking', 'Status', 'Schedule date', 'Call time', 'Pick-up address', 'Vehicle type', 'Weight (kg)', 'Volume (cbm)', 'Drop-offs', 'Vehicle plate', 'Driver(s)', 'Rejection reason', 'Cancelled', 'Delivered', 'Completion confirmed', 'Confirmed how', 'Problem reported', 'Problem reported at', 'Problem resolution', 'Problem resolved at', 'Booked at'],
      rows: bookings.map((r) => [r.ref, label(r.status), r.schedule_date, r.call_time, r.origin, r.truck_type_needed, r.required_weight_kg, r.required_volume_cbm, r.drop_offs, r.plate, r.drivers, r.rejection_reason, r.cancelled_at, r.delivered_at, r.completion_confirmed_at, r.confirmed_how, r.client_issue_note, r.client_issue_reported_at, r.client_issue_resolution_note, r.client_issue_resolved_at, r.created_at]) },
    { name: 'drop_offs.csv',
      headers: ['Booking', 'Drop-off no.', 'Address', 'Status', 'Delivered', 'Proof taken', 'Notes', 'Latitude', 'Longitude'],
      rows: dropOffs.map((r) => [r.ref, r.sequence_order, r.address, label(r.status), r.delivered_at, r.proof_at, r.notes, r.latitude, r.longitude]) },
    { name: 'cargo.csv',
      headers: ['Booking', 'Drop-off no.', 'Product', 'Unit', 'Commodity', 'Handling code', 'Additional handling code', 'Quantity', 'Weight (kg)', 'Volume (cbm)', 'Length', 'Width', 'Height', 'Dimension unit', 'Notes'],
      rows: rowsOf(cargo, ['ref', 'sequence_order', 'product', 'unit', 'commodity', 'shc', 'ashc', 'quantity', 'weight_kg', 'volume_cbm', 'length_cm', 'width_cm', 'height_cm', 'dimension_unit', 'notes']) },
    { name: 'stop_times.csv',
      headers: ['Booking', 'Trip no.', 'Drop-off no.', 'Stage', 'Time', 'Recorded by'],
      rows: stopTimes.map((r) => [r.ref, r.trip_number, r.sequence_order ?? 'Pick-up', label(r.stage), r.at, r.recorded]) },
    { name: 'documents.csv',
      headers: ['Booking', 'Type', 'Detail', 'Uploaded', 'File in this zip'],
      rows: documents },
    { name: 'support_tickets.csv',
      headers: ['Ticket no.', 'Subject', 'Category', 'Booking', 'Status', 'Message', 'Opened', 'Resolved', 'Resolution'],
      rows: tickets.map((r) => [r.ticket_number, r.subject, label(r.category), r.ref, label(r.status), r.message, r.created_at, r.resolved_at, r.resolution_note]) },
    { name: 'support_ticket_replies.csv',
      headers: ['Ticket no.', 'From', 'Name', 'Message', 'Received'],
      rows: rowsOf(ticketReplies, ['ticket_number', 'who', 'from_name', 'body_text', 'received_at']) },
    { name: 'chat_support.csv',
      headers: ['Chat no.', 'Title', 'From', 'Message', 'Picture in this zip', 'Sent'],
      rows: rowsOf(withFile(chatSupport, 'files/chat_support'), ['conversation_number', 'title', 'who', 'content', 'file', 'sent_at']) },
    { name: 'messages.csv',
      headers: ['Conversation with', 'From', 'Message', 'Picture in this zip', 'Sent'],
      rows: rowsOf(withFile(direct, 'files/messages'), ['with_whom', 'sender', 'content', 'file', 'sent_at']) },
    { name: 'group_messages.csv',
      headers: ['Group', 'From', 'Message', 'Picture in this zip', 'Sent'],
      rows: rowsOf(withFile(group, 'files/group_messages'), ['group_name', 'sender', 'content', 'file', 'sent_at']) },
  ]

  return { sheets, files, notes: [] }
}

// ── Building the zip ──────────────────────────────────────────────────────

function readme(c: ClientRow, generatedAt: Date, sheets: Sheet[], packed: number, notes: string[]): Uint8Array {
  const company = c.company_name?.trim() || 'Your company'
  const lines = [
    `${company}: data export from 8338 Logistics`,
    `Made on ${readableAt(generatedAt)}, after the contract that ended on ${readableDay(c.contract_valid_until)}.`,
    '',
    'The .csv files open in Excel, Google Sheets or Numbers. Times are Philippine time (YYYY-MM-DD HH:MM).',
    '',
    ...sheets.map((s) => `  ${s.name.padEnd(28)} ${s.rows.length} row${s.rows.length === 1 ? '' : 's'}`),
    '',
    `  files/                       ${packed} delivery document${packed === 1 ? '' : 's'}, photo${packed === 1 ? '' : 's'} and chat picture${packed === 1 ? '' : 's'}`,
    '',
    'documents.csv lists every delivery document and photo by booking, with where it is in this zip.',
    '',
    ...(notes.length ? ['Not included:', ...notes.map((n) => `  - ${n}`), ''] : []),
    'Questions, or want to renew? Reply to the email this link came in.',
  ]
  return new TextEncoder().encode(lines.join('\r\n') + '\r\n')
}

/** Writes the zip to `path`, a stored file at a time, so memory stays at one file. */
async function writeZip(path: string, c: ClientRow, data: Collected, generatedAt: Date): Promise<number> {
  const out: WriteStream = createWriteStream(path)
  const broke: { error: Error | null } = { error: null }
  out.on('error', (err) => { broke.error = err })

  const zip = new Zip((err, chunk, final) => {
    if (err) { broke.error = err; return }
    out.write(chunk)
    if (final) out.end()
  })
  const drain = async () => {
    if (broke.error) throw broke.error
    if (out.writableNeedDrain) await once(out, 'drain')
  }
  const addSmall = async (name: string, bytes: Uint8Array) => {
    const f = new ZipDeflate(name, { level: 6 })
    zip.add(f)
    f.push(bytes, true)
    await drain()
  }

  // Stored files first, so the README can say what was left out.
  let total  = 0
  let packed = 0
  const missing = new Set<string>()
  for (const file of data.files) {
    if (total >= MAX_FILE_BYTES) {
      data.notes.push(`${file.path}: the export reached its size limit; ask 8338 for this file.`)
      missing.add(file.path)
      continue
    }
    let body: Readable
    try {
      body = (await openFile(keyOf(file.ref))).Body as Readable
    } catch {
      data.notes.push(`${file.path}: the stored file could not be read.`)
      missing.add(file.path)
      continue
    }
    // Photos and PDFs are already compressed: stored, not deflated again.
    const entry = new ZipPassThrough(file.path)
    zip.add(entry)
    for await (const chunk of body) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as Buffer)
      total += bytes.length
      entry.push(bytes)
      await drain()
    }
    entry.push(new Uint8Array(0), true)
    packed++
    await drain()
  }

  // A sheet that pointed at a file that is not in the zip says so.
  if (missing.size) {
    for (const s of data.sheets) {
      for (const row of s.rows) {
        for (let i = 0; i < row.length; i++) if (typeof row[i] === 'string' && missing.has(row[i] as string)) row[i] = 'Not included (see README.txt)'
      }
    }
  }

  await addSmall('README.txt', readme(c, generatedAt, data.sheets, packed, data.notes))
  for (const s of data.sheets) await addSmall(s.name, csv(s.headers, s.rows))
  zip.end()

  if (!out.writableFinished) await once(out, 'finish')
  if (broke.error) throw broke.error
  return packed
}

// ── The export ────────────────────────────────────────────────────────────

interface ExportRow {
  export_id:  string
  status:     string
  file_ref:   string | null
  bytes:      string | null
  file_count: number | null
  attempts:   number
}

/** The day sign-in closes, counted from the contract end date (lib/contract-status). */
const CLOSES_AFTER_DAYS = CONTRACT_GRACE_DAYS + 1

/**
 * A copy emailed before sign-in closed (sent by hand with the script, e.g. a
 * sample or on the client's request). It does not count as the closing export:
 * on the day sign-in closes the export is built again from the final data and
 * sent with a new link (the early link then stops working).
 */
const SENT_EARLY = (t: string) =>
  `(${t}.status IN ('sent', 'expired') AND ${t}.sent_at IS NOT NULL
    AND (${t}.sent_at AT TIME ZONE 'Asia/Manila')::date < ${t}.contract_valid_until + ${CLOSES_AFTER_DAYS})`

/**
 * Claims the export for this client and contract end date. Returns null when
 * another server is building it, it was already sent, or it has failed too
 * often. A 'building' claim older than an hour is taken over (a server died).
 * A copy sent before sign-in closed is taken over too (SENT_EARLY). A forced
 * send or a takeover starts the attempt count again.
 */
async function claim(c: ClientRow, force: boolean): Promise<ExportRow | null> {
  const { rows } = await pool.query<ExportRow>(`
    INSERT INTO client_data_exports (client_id, contract_valid_until, status, attempts)
    VALUES ($1, $2, 'building', 1)
    ON CONFLICT (client_id, contract_valid_until) DO UPDATE
       SET status = CASE WHEN client_data_exports.status = 'ready' AND client_data_exports.file_ref IS NOT NULL
                         THEN 'ready' ELSE 'building' END,
           attempts = CASE WHEN $3::boolean OR ${SENT_EARLY('client_data_exports')}
                           THEN 1 ELSE client_data_exports.attempts + 1 END,
           updated_at = now()
     WHERE ($3::boolean AND client_data_exports.status <> 'building')
        OR ${SENT_EARLY('client_data_exports')}
        OR (client_data_exports.status IN ('failed', 'ready') AND client_data_exports.attempts < $4)
        OR (client_data_exports.status = 'building' AND client_data_exports.updated_at < now() - interval '1 hour')
    RETURNING export_id, status, file_ref, bytes, file_count, attempts`,
    [c.client_id, c.contract_valid_until, force, MAX_ATTEMPTS])
  return rows[0] ?? null
}

/**
 * Builds (if needed) and emails one client's export. `force` (a person asked
 * for it again, e.g. the link expired) rebuilds from today's data and sends a
 * new link; the old link stops working.
 */
export async function sendClientDataExport(c: ClientRow, opts: { force?: boolean } = {}): Promise<'sent' | 'skipped'> {
  if (!c.email) {
    logSystem({
      log_level: 'warn', event_type: 'email_event', source: 'client-data-export',
      message:   `No email on file for ${c.company_name ?? 'a client'}, so their data export cannot be sent.`,
      metadata:  { client_id: c.client_id },
    })
    return 'skipped'
  }
  const row = await claim(c, !!opts.force)
  if (!row) return 'skipped'

  const tmp = join(tmpdir(), `client-export-${randomUUID()}.zip`)
  try {
    let fileRef  = row.status === 'ready' && !opts.force ? row.file_ref : null
    let bytes    = Number(row.bytes ?? 0)
    let packed   = row.file_count ?? 0

    if (!fileRef) {
      const generatedAt = new Date()
      const data = await collect(c)
      packed = await writeZip(tmp, c, data, generatedAt)
      const name = `${safeName(c.company_name ?? 'client', 'client').replace(/\s+/g, '-')}-8338-data-${phDay(generatedAt)}.zip`
      const stored = await putFileFromPath(tmp, { folder: 'data_exports', fileName: name, contentType: 'application/zip' })
      // A rebuilt export replaces the old copy.
      if (row.file_ref && row.file_ref !== stored.ref) await deleteFile(row.file_ref).catch(() => {})
      fileRef = stored.ref
      bytes   = stored.bytes
      await pool.query(
        `UPDATE client_data_exports SET status = 'ready', file_ref = $2, bytes = $3, file_count = $4, last_error = NULL, updated_at = now()
          WHERE export_id = $1`,
        [row.export_id, fileRef, bytes, packed])
    }

    // A new secret each time a link is emailed; only its hash is stored.
    const token     = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + DATA_EXPORT_LINK_DAYS * DAY_MS)
    await pool.query(
      `UPDATE client_data_exports SET token_hash = $2, expires_at = $3, updated_at = now() WHERE export_id = $1`,
      [row.export_id, hashToken(token), expiresAt])

    await sendClientDataExportEmail({
      to:          c.email,
      firstName:   c.first_name,
      companyName: c.company_name,
      url:         buildDataExportUrl(token),
      endedOn:     readableDay(c.contract_valid_until),
      expiresOn:   readableAt(expiresAt),
      size:        readableSize(bytes),
    })

    await pool.query(
      `UPDATE client_data_exports SET status = 'sent', sent_at = now(), emailed_to = $2, download_count = 0, updated_at = now()
        WHERE export_id = $1`,
      [row.export_id, c.email])
    logSystem({
      log_level: 'info', event_type: 'email_event', source: 'client-data-export',
      message:   `Data export emailed to ${c.company_name ?? 'a client'} (${readableSize(bytes)}, ${packed} files); the link works until ${readableAt(expiresAt)}.`,
      metadata:  { client_id: c.client_id, export_id: row.export_id, bytes, files: packed, forced: !!opts.force },
    })
    return 'sent'
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // A built zip stays 'ready' so the next try only resends the email.
    await pool.query(
      `UPDATE client_data_exports SET status = CASE WHEN file_ref IS NOT NULL THEN 'ready' ELSE 'failed' END,
              last_error = $2, updated_at = now() WHERE export_id = $1`,
      [row.export_id, message.slice(0, 500)]).catch(() => {})
    logSystemError('client-data-export', 'cron_job', err, {
      client_id: c.client_id, export_id: row.export_id, attempt: row.attempts, gives_up: row.attempts >= MAX_ATTEMPTS,
    })
    throw err
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

const CLIENT_SELECT = `
  SELECT c.client_id, c.user_id, c.company_name, u.first_name, u.email,
         to_char(c.contract_valid_until, 'YYYY-MM-DD') AS contract_valid_until
    FROM clients c JOIN users u ON u.user_id = c.user_id`

/** For a person sending it again (scripts/send-client-data-export.ts). */
export async function findClientForExport(email: string): Promise<ClientRow | null> {
  const { rows } = await pool.query<ClientRow>(
    `${CLIENT_SELECT} WHERE lower(u.email) = lower($1) AND c.contract_valid_until IS NOT NULL`, [email])
  return rows[0] ?? null
}

/** Deletes the zips whose links have expired. */
async function expireOld(): Promise<number> {
  const { rows } = await pool.query<{ export_id: string; file_ref: string | null }>(
    `SELECT export_id, file_ref FROM client_data_exports
      WHERE status IN ('ready', 'sent') AND expires_at IS NOT NULL AND expires_at < now()`)
  let cleared = 0
  for (const r of rows) {
    try {
      if (r.file_ref) await deleteFile(r.file_ref)
    } catch {
      // deleteFile logged it. The row stays as it is: the link already refuses
      // (expires_at has passed) and the next tick tries the delete again.
      continue
    }
    cleared++
    await pool.query(
      // token_hash stays, so an old link says "expired" (410) rather than "not valid".
      `UPDATE client_data_exports SET status = 'expired', file_ref = NULL, updated_at = now() WHERE export_id = $1`,
      [r.export_id])
  }
  return cleared
}

/** One pass: sends the exports that are due, then clears expired ones. Exported for scripts. */
export async function runClientDataExportTick(now = new Date()): Promise<{ due: number; sent: number; failed: number; expired: number }> {
  const today = phDay(now)
  // Sign-in closes on valid_until + 8 (lib/contract-status). Catch up a few days, no further.
  const closedFrom = addDays(today, -(CLOSES_AFTER_DAYS + CATCH_UP_DAYS))
  const closedTo   = addDays(today, -CLOSES_AFTER_DAYS)
  const { rows } = await pool.query<ClientRow>(
    `${CLIENT_SELECT}
      WHERE c.contract_valid_until BETWEEN $1::date AND $2::date
        AND u.status <> 'archived'
        AND NOT EXISTS (
          SELECT 1 FROM client_data_exports e
           WHERE e.client_id = c.client_id AND e.contract_valid_until = c.contract_valid_until
             AND NOT ${SENT_EARLY('e')}
             AND (e.status IN ('sent', 'expired') OR e.attempts >= $3))`,
    [closedFrom, closedTo, MAX_ATTEMPTS])

  let sent = 0
  let failed = 0
  for (const c of rows) {
    try {
      if (await sendClientDataExport(c) === 'sent') sent++
    } catch {
      failed++
    }
  }
  const expired = await expireOld()

  logSystem({
    log_level:  failed ? 'warn' : 'info',
    event_type: 'cron_job',
    source:     'client-data-export.scheduler',
    message:    `Client data export tick: ${sent} sent, ${failed} failed, ${expired} expired link${expired === 1 ? '' : 's'} cleared`,
    metadata:   { due: rows.length, sent, failed, expired, window: [closedFrom, closedTo] },
  })
  return { due: rows.length, sent, failed, expired }
}

// ── The download link ─────────────────────────────────────────────────────

export type ExportLookup =
  | { state: 'ok'; export_id: string; file_ref: string; bytes: number; company_name: string | null; contract_valid_until: string; expires_at: string }
  | { state: 'expired' }
  | { state: 'unknown' }

export async function findExportByToken(token: string): Promise<ExportLookup> {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return { state: 'unknown' }
  const { rows } = await pool.query<{
    export_id: string; status: string; file_ref: string | null; bytes: string | null
    expires_at: Date | null; company_name: string | null; contract_valid_until: string
  }>(
    `SELECT e.export_id, e.status, e.file_ref, e.bytes, e.expires_at, c.company_name,
            to_char(e.contract_valid_until, 'YYYY-MM-DD') AS contract_valid_until
       FROM client_data_exports e JOIN clients c ON c.client_id = e.client_id
      WHERE e.token_hash = $1`,
    [hashToken(token)])
  const r = rows[0]
  if (!r) return { state: 'unknown' }
  if (r.status === 'expired' || !r.file_ref || !r.expires_at || r.expires_at.getTime() <= Date.now()) return { state: 'expired' }
  return {
    state: 'ok', export_id: r.export_id, file_ref: r.file_ref, bytes: Number(r.bytes ?? 0),
    company_name: r.company_name, contract_valid_until: r.contract_valid_until, expires_at: r.expires_at.toISOString(),
  }
}

export async function markDownloaded(exportId: string): Promise<void> {
  await pool.query(
    `UPDATE client_data_exports SET download_count = download_count + 1, last_downloaded_at = now() WHERE export_id = $1`,
    [exportId])
}

// ── Scheduler ─────────────────────────────────────────────────────────────

const TICK_MS = 60 * 60 * 1000
let timer: NodeJS.Timeout | null = null
let running = false

function tick(): void {
  if (running) return
  running = true
  runClientDataExportTick()
    .catch((err) => logSystemError('client-data-export.scheduler', 'cron_job', err))
    .finally(() => { running = false })
}

/** Hourly, like the contract reminders. Safe to call once at boot; a second call is ignored. */
export function startClientDataExportScheduler(): void {
  if (timer) return
  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  setTimeout(tick, 60_000).unref?.()
}
