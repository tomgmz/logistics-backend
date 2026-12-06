/**
 * Wipe every booking (and what hangs off it) plus every log.
 *
 *   node scripts/purge-bookings-and-logs.mjs --dry-run   # report only, rolls back
 *   node scripts/purge-bookings-and-logs.mjs             # delete
 *
 * Removes: bookings + destinations, cargo, trips, stops, milestones, pauses,
 * revisions, crew changes, nav claims, crew replacements, late confirmations,
 * assignments (cascade); deliveries; booking-linked documents and driver
 * reports; booking pings; the booking number counter; notifications;
 * audit_logs, system_logs, system_log_issues, login_history; and the stored
 * files those rows point at.
 *
 * Keeps: users, clients, drivers ('assigned' -> 'available'), vehicles
 * ('in_use' -> 'available') with odometer readings and services, driver
 * reports with no booking, conversations, support tickets (booking link set
 * NULL by the FK). No folder sweep: odometer photos share delivery_proofs/.
 *
 * A JSON snapshot of the deleted rows is written to backups/ first.
 *
 * WRITES TO WHATEVER DATABASE_URL POINTS AT, WHICH IS PRODUCTION.
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { assetFromRef, deleteStoredFile } from './lib/stored-files.mjs'

const dryRun = process.argv.includes('--dry-run')

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
})
pool.on('error', (err) => console.error('pool client error:', err.message))

// [table, where clause for the rows that will be deleted]
const SNAPSHOT = [
  ['bookings', 'true'], ['booking_destinations', 'true'], ['booking_cargo_items', 'true'],
  ['booking_trips', 'true'], ['booking_trip_stops', 'true'], ['booking_trip_cargo', 'true'],
  ['stop_milestones', 'true'], ['booking_pauses', 'true'], ['booking_revisions', 'true'],
  ['booking_crew_changes', 'true'], ['booking_nav_claims', 'true'], ['crew_replacements', 'true'],
  ['late_confirmations', 'true'], ['driver_assignments', 'true'], ['truck_assignments', 'true'],
  ['deliveries', 'true'], ['booking_reference_counters', 'true'],
  ['documents', 'booking_id is not null or delivery_id is not null'],
  ['driver_reports', 'booking_id is not null'],
  ['driver_location_history', 'booking_id is not null'],
  ['record_locks', "resource_type = 'booking'"],
  ['notifications', 'true'], ['audit_logs', 'true'], ['system_logs', 'true'],
  ['system_log_issues', 'true'], ['login_history', 'true'],
]

if (!dryRun) {
  const snapshot = {}
  for (const [t, where] of SNAPSHOT) {
    const rows = []
    for (let offset = 0; ; offset += 1000) {
      const page = (await pool.query(`select * from ${t} where ${where} order by ctid limit 1000 offset ${offset}`)).rows
      rows.push(...page)
      if (page.length < 1000) break
    }
    snapshot[t] = rows
    console.log(`  backed up ${t.padEnd(28)} ${rows.length}`)
  }
  const dir = path.join(process.cwd(), 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `purge-bookings-and-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(file, JSON.stringify(snapshot))
  console.log(`snapshot -> ${file}\n`)
}

const db = await pool.connect()
const assets = []

try {
  await db.query('BEGIN')

  const driverIds = (await db.query(
    `select driver_id from deliveries where driver_id is not null
     union select second_driver_id from deliveries where second_driver_id is not null
     union select driver_id from driver_assignments where driver_id is not null`,
  )).rows.map((r) => r.driver_id)

  // Files referenced ONLY by rows being deleted (odometer/fleet files are kept).
  const urls = (await db.query(
    `select pickup_proof_photo_url as url from bookings
     union all select unnest(transaction_documents) from bookings
     union all select proof_photo_url from booking_destinations
     union all select pickup_proof_photo_url from booking_trips
     union all select proof_photo_url from booking_trip_stops
     union all select transfer_photo_url from crew_replacements
     union all select proof_photo_url from late_confirmations
     union all select file_url from documents where booking_id is not null or delivery_id is not null
     union all select unnest(photo_urls) from driver_reports where booking_id is not null
     union all select unnest(video_urls) from driver_reports where booking_id is not null`,
  )).rows.map((r) => r.url).filter(Boolean)
  const kept = new Set((await db.query(
    `select photo_url u from truck_odometer_readings where photo_url is not null
     union select file_url from documents where booking_id is null and delivery_id is null and file_url is not null
     union select unnest(photo_urls) from driver_reports where booking_id is null
     union select unnest(video_urls) from driver_reports where booking_id is null`,
  )).rows.map((r) => r.u))

  const unparsed = []
  for (const url of new Set(urls)) {
    if (kept.has(url)) continue
    const a = assetFromRef(url)
    if (a) assets.push(a)
    else unparsed.push(url)
  }
  console.log(`stored files to delete: ${assets.length}${unparsed.length ? ` (+${unparsed.length} unparseable)` : ''}`)
  for (const u of unparsed) console.log(`   ?! ${u}`)
  console.log('')

  const step = async (label, sql, params) => {
    const { rowCount } = await db.query(sql, params)
    console.log(`  ${label.padEnd(48)} ${rowCount}`)
  }

  await step('driver_location_history (booking pings)', `delete from driver_location_history where booking_id is not null`)
  await step('documents (booking/delivery-linked)', `delete from documents where booking_id is not null or delivery_id is not null`)
  await step('driver_reports (booking-linked)', `delete from driver_reports where booking_id is not null`)
  await step('booking_destinations', `delete from booking_destinations`)
  await step('deliveries', `delete from deliveries`)
  await step('bookings (+ all cascading booking tables)', `delete from bookings`)
  await step('booking_reference_counters (number reset)', `delete from booking_reference_counters`)
  await step('record_locks (booking)', `delete from record_locks where resource_type = 'booking'`)
  await step("drivers 'assigned' -> 'available'",
    `update drivers set status = 'available', updated_at = now()
      where driver_id = any($1::uuid[]) and status = 'assigned'`, [driverIds])
  // With every booking gone, no truck can still be on one.
  await step("trucks 'in_use' -> 'available'",
    `update trucks set status = 'available', updated_at = now() where status = 'in_use'`)

  await step('notifications', `delete from notifications`)
  await step('audit_logs', `delete from audit_logs`)
  await step('system_logs', `delete from system_logs`)
  await step('system_log_issues', `delete from system_log_issues`)
  await step('login_history', `delete from login_history`)

  const after = (await db.query(
    SNAPSHOT.map(([t]) => `select '${t}' t, count(*)::int n from ${t}`).join(' union all '),
  )).rows
  console.log('\nafter (whole table):')
  for (const r of after) console.log(`  ${r.t.padEnd(28)} ${r.n}`)

  if (dryRun) {
    await db.query('ROLLBACK')
    console.log('\nDRY RUN - rolled back, nothing changed. Stored files untouched.')
    process.exit(0)
  }
  await db.query('COMMIT')
  console.log('\nDatabase committed.')
} catch (err) {
  await db.query('ROLLBACK').catch(() => {})
  console.error('\nRolled back, nothing changed:', err.message)
  process.exit(1)
} finally {
  db.release()
}

console.log('\nStored files:')
for (const a of assets) {
  console.log(`  ${(await deleteStoredFile(a)).padEnd(9)} ${a.key}`)
}

await pool.end()
process.exit(0)
