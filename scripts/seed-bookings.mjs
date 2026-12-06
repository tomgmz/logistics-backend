/**
 * 24 test bookings, 3 in each of the 8 statuses (user 2026-12-06), on the
 * clients, vehicles and drivers already in the system, after making every
 * vehicle assignable.
 *
 *   npx tsx scripts/seed-bookings.mjs --dry-run   # build everything, then roll back + remove uploaded files
 *   npx tsx scripts/seed-bookings.mjs             # insert for real
 *   npx tsx scripts/teardown-scenarios.mjs [--yes] # removes the bookings again (same manifest format)
 *
 * Part 1, vehicle fixes (kept, NOT in the manifest, so a teardown leaves the
 * fleet assignable):
 *   - FTH 478: the breakdown hold pointed at a booking and report that were
 *     purged; it is cleared.
 *   - DBE 111: past its monthly service; a service is recorded on 2026-11-30
 *     at its current odometer.
 *   - every vehicle gets a passing BLOWBAGETS check and status 'available'.
 *
 * Part 2, bookings (all in the manifest):
 *   Pending, Approved, Rejected: no crew.
 *   Assigned + In Transit: the two real drivers take one each (with a
 *   vehicle); one more of each has a vehicle only and one has no crew (the
 *   user's choice: only 2 drivers exist). 4 vehicles end up In Use, 2 free.
 *   Delivered, Completed, Failed: finished runs on DBE 111 this past week,
 *   back at the parking, return odometers recorded.
 *
 * The schedulers act on these rows like real ones (3-day auto-complete,
 * completion reminders to the clients, delay checks).
 *
 * WRITES TO WHATEVER DATABASE_URL POINTS AT, WHICH IS PRODUCTION.
 */
import 'dotenv/config'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import sharp from 'sharp'
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'

const DRY = process.argv.includes('--dry-run')
const MANIFEST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'seed-scenarios.manifest.json')
if (!DRY && fs.existsSync(MANIFEST)) {
  console.error(`${MANIFEST} already exists. Run the teardown first (or delete the file if it is stale).`)
  process.exit(1)
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
const s3 = new S3Client({
  region: 'auto', endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, forcePathStyle: true,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '' },
})
const BUCKET = process.env.R2_FILES_BUCKET

const manifest = { created_at: new Date().toISOString(), kind: 'seed-bookings', auth_user_ids: [], files: [], tables: {} }
const track = (table, id) => { (manifest.tables[table] ??= []).push(id) }

// ------------------------------------------------------------------ helpers
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000
const pick = (arr, i) => arr[((i % arr.length) + arr.length) % arr.length]
const phDay = (offset = 0) => new Date(Date.now() + 8 * HOUR + offset * DAY).toISOString().slice(0, 10)
const at   = (ymd, hhmm) => new Date(`${ymd}T${hhmm}:00+08:00`)
const ago  = (minutes) => new Date(Date.now() - minutes * MIN)
const plus = (d, minutes) => new Date(d.getTime() + minutes * MIN)
const NOW  = new Date()

const PLACES = [
  { a: 'Km 14 East Service Road, Paranaque City', lat: 14.4950, lng: 121.0410 },
  { a: 'Alabang-Zapote Road, Muntinlupa City', lat: 14.4231, lng: 121.0300 },
  { a: 'Maharlika Village, Taguig City', lat: 14.5040, lng: 121.0520 },
  { a: 'EDSA corner Shaw Boulevard, Mandaluyong City', lat: 14.5814, lng: 121.0536 },
  { a: 'Commonwealth Avenue, Quezon City', lat: 14.6850, lng: 121.0800 },
  { a: 'MacArthur Highway, Valenzuela City', lat: 14.7000, lng: 120.9830 },
  { a: 'Ortigas Avenue Extension, Pasig City', lat: 14.5880, lng: 121.1010 },
  { a: 'Marcos Highway, Marikina City', lat: 14.6330, lng: 121.1050 },
  { a: 'Gil Puyat Avenue, Makati City', lat: 14.5540, lng: 121.0140 },
]
const COMMODITIES = ['Beverages', 'Snacks', 'Personal Care', 'Household Cleaning', 'Canned Goods', 'Dairy', 'Condiments', 'Instant Noodles']
const PRODUCTS    = ['Bottled Water 500ml', 'Potato Chips 60g', 'Shampoo Sachet', 'Dishwashing Liquid 250ml', 'Corned Beef 150g', 'Evaporated Milk 370ml', 'Soy Sauce 1L', 'Instant Pancit Canton 60g']
const ALL_PASS    = { air: true, gas: true, oil: true, tires: true, water: true, brakes: true, engine: true, lights: true, battery: true }

function roadKm(a, b) {
  const R = 6371, toRad = (x) => (x * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h)) * 1.3
}
const routeKey = (pts) => pts.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|')

async function upload(folder, label, sub, color) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="720">
    <rect width="100%" height="100%" fill="${color}"/>
    <text x="480" y="330" font-family="Arial, sans-serif" font-size="64" font-weight="bold" fill="#ffffff" text-anchor="middle">${label}</text>
    <text x="480" y="410" font-family="Arial, sans-serif" font-size="32" fill="#ffffff" text-anchor="middle">${sub}</text>
    <text x="480" y="640" font-family="Arial, sans-serif" font-size="24" fill="#ffffff" text-anchor="middle">8338 Logistics · test file</text>
  </svg>`
  const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer()
  const key = `${folder}/seed-${crypto.randomUUID()}.jpg`
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: buf, ContentType: 'image/jpeg' }))
  manifest.files.push(key)
  return `r2://${key}`
}
async function removeFiles() {
  for (const key of manifest.files) { try { await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })) } catch { /* listed below */ } }
  console.log(`Removed ${manifest.files.length} uploaded files.`)
}

// ------------------------------------------------------------- the people + fleet
const PLATE = { FTY: 'FTY 654', GVH: 'GVH 576', BES: 'BES 1234', FTH: 'FTH 478', ABC: 'ABC 1234', DBE: 'DBE 111' }
const CLIENT_EMAILS = [ // the test clients (yopmail inboxes), never a real company's address
  'alt.h3-fojjmb6d@yopmail.com', 'alt.zu-9o9nseno@yopmail.com', 'tratremmebuwo-2600@yopmail.com',
  'fetasoni.golamuni-37210@yopmail.com', 'alt.x2-7he5pmc@yopmail.com', 'alt.t2-ept2amw@yopmail.com',
]

/**
 * One row per booking. crew: 'driver' = a real driver + vehicle, 'truck' =
 * vehicle only, undefined = none. slot = the start time of a finished run
 * (two runs a day on DBE 111).
 */
const S = [
  { label: 'Pending 1',  status: 'pending',   day: 1, stops: 1 },
  { label: 'Pending 2',  status: 'pending',   day: 2, stops: 2 },
  { label: 'Pending 3',  status: 'pending',   day: 3, stops: 1 },
  { label: 'Approved 1', status: 'approved',  day: 1, stops: 2 },
  { label: 'Approved 2', status: 'approved',  day: 2, stops: 1 },
  { label: 'Approved 3', status: 'approved',  day: 3, stops: 2 },
  { label: 'Rejected 1 (General Manager)', status: 'cancelled', day: 2, stops: 1, rejected: 'Drop-off address is incomplete' },
  { label: 'Rejected 2 (General Manager)', status: 'cancelled', day: 4, stops: 2, rejected: 'Route not serviceable on the requested date' },
  { label: 'Rejected 3 (client cancelled)', status: 'cancelled', day: 3, stops: 1, clientCancel: true },
  { label: 'Assigned 1 (driver + vehicle)', status: 'assigned', day: 1, stops: 2, crew: 'driver', driver: 0, truck: 'FTY' },
  { label: 'Assigned 2 (vehicle only)',     status: 'assigned', day: 2, stops: 1, crew: 'truck', truck: 'GVH' },
  { label: 'Assigned 3 (no crew)',          status: 'assigned', day: 3, stops: 1 },
  { label: 'In transit 1 (driver + vehicle)', status: 'in_transit', day: 0, stops: 2, crew: 'driver', driver: 1, truck: 'BES' },
  { label: 'In transit 2 (vehicle only)',     status: 'in_transit', day: 0, stops: 1, crew: 'truck', truck: 'FTH' },
  { label: 'In transit 3 (no crew)',          status: 'in_transit', day: 0, stops: 1 },
  // Finished runs on DBE 111, oldest first (odometer climbs in this order).
  { label: 'Failed 1',    status: 'failed',    day: -5, slot: '08:00', stops: 1, crew: 'driver', driver: 0, truck: 'DBE' },
  { label: 'Failed 2',    status: 'failed',    day: -5, slot: '13:00', stops: 2, crew: 'driver', driver: 1, truck: 'DBE' },
  { label: 'Failed 3',    status: 'failed',    day: -4, slot: '08:00', stops: 1, crew: 'driver', driver: 0, truck: 'DBE' },
  { label: 'Completed 1 (automatically after 3 days)', status: 'completed', day: -4, slot: '13:00', stops: 2, crew: 'driver', driver: 1, truck: 'DBE', auto: true },
  { label: 'Completed 2 (confirmed by the client)',    status: 'completed', day: -3, slot: '08:00', stops: 1, crew: 'driver', driver: 0, truck: 'DBE' },
  { label: 'Completed 3 (confirmed by the client)',    status: 'completed', day: -3, slot: '13:00', stops: 2, crew: 'driver', driver: 1, truck: 'DBE' },
  { label: 'Delivered 1', status: 'delivered', day: -2, slot: '08:00', stops: 1, crew: 'driver', driver: 0, truck: 'DBE' },
  { label: 'Delivered 2', status: 'delivered', day: -1, slot: '08:00', stops: 2, crew: 'driver', driver: 1, truck: 'DBE' },
  { label: 'Delivered 3', status: 'delivered', day: -1, slot: '13:00', stops: 1, crew: 'driver', driver: 0, truck: 'DBE' },
]

console.log(DRY ? 'DRY RUN: everything is built, then rolled back.\n' : 'Writing to PRODUCTION.\n')
console.log('Uploading proof placeholders…')
const FILES = {
  pickup:   await upload('delivery_proofs/stamped', 'PICKUP PROOF', 'loaded at the warehouse', '#1d4ed8'),
  dropoff:  await upload('delivery_proofs/stamped', 'DROP-OFF PROOF', 'signed DR + goods', '#15803d'),
  odometer: await upload('odometer', 'ODOMETER', 'dashboard reading', '#374151'),
}

const db = await pool.connect()
try {
  await db.query('BEGIN')
  const q = async (sql, params) => (await db.query(sql, params)).rows
  const ins = async (table, pk, row, keep = false) => {
    const cols = Object.keys(row)
    const vals = Object.values(row).map((v) =>
      v instanceof Date ? v.toISOString() : v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v)
    const id = (await db.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, k) => `$${k + 1}`).join(', ')}) RETURNING ${pk}`, vals,
    )).rows[0][pk]
    if (!keep) track(table, id)
    return id
  }
  const upd = (table, pk, id, row) => {
    const cols = Object.keys(row)
    const vals = Object.values(row).map((v) => (v instanceof Date ? v.toISOString() : v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v))
    return db.query(`UPDATE ${table} SET ${cols.map((c, k) => `${c} = $${k + 2}`).join(', ')} WHERE ${pk} = $1`, [id, ...vals])
  }

  // -------------------------------------------------------------- lookups
  const trucks = {}
  for (const [k, plate] of Object.entries(PLATE)) {
    const [t] = await q(`select t.*, m.name as model_name from trucks t left join truck_models m using (model_id) where plate_number = $1 and status <> 'archived'`, [plate])
    if (!t) throw new Error(`vehicle ${plate} not found`)
    trucks[k] = t
  }
  const drivers = await q(`select d.driver_id, u.first_name, u.last_name from drivers d join users u using (user_id)
                            where u.status = 'active' and not d.is_external order by d.created_at`)
  if (drivers.length < 2) throw new Error(`expected 2 drivers, found ${drivers.length}`)
  const clients = await q(`select c.client_id, u.user_id from clients c join users u using (user_id)
                            where u.email = any($1) and u.status = 'active' order by u.email`, [CLIENT_EMAILS])
  if (clients.length === 0) throw new Error('no test clients found')
  const [gm]   = await q(`select user_id from users where role = 'general_manager' and status = 'active' limit 1`)
  const opss   = await q(`select user_id from users where role = 'operations_manager' and status = 'active' order by created_at`)
  const fleets = await q(`select user_id from users where role = 'fleet_manager' and status = 'active' order by created_at`)
  const counterBefore = await q(`select period, last_value from booking_reference_counters`)

  // ------------------------------------------------------- part 1: fleet fixes
  console.log('Fixing vehicles…')
  await upd('trucks', 'truck_id', trucks.FTH.truck_id, {
    maintenance_reason: null, maintenance_since: null, maintenance_booking_id: null, maintenance_report_id: null, maintenance_note: null,
  })
  // DBE 111 was due on 2026-12-05: serviced the day after its last reading, before this week's runs.
  await ins('truck_services', 'service_id', {
    truck_id: trucks.DBE.truck_id, serviced_at: '2026-11-30', odometer_km: trucks.DBE.odometer_km,
    work_done: 'Routine service: oil and filter change, brake check', workshop: null, receipt_url: null, recorded_by: fleets[0]?.user_id ?? null,
  }, true)
  await upd('trucks', 'truck_id', trucks.DBE.truck_id, { last_service_at: '2026-11-30', last_service_odometer_km: trucks.DBE.odometer_km })

  // ------------------------------------------------------------ part 2: bookings
  console.log('Creating bookings…')
  const odo = { DBE: trucks.DBE.odometer_km }
  const lastReturn = {}
  const liveDrivers = new Set(), liveTrucks = new Set()
  const made = []

  for (const [n, sc] of S.entries()) {
    const client = pick(clients, n)
    const sched = phDay(sc.day)
    const onRoad = sc.status === 'in_transit'
    const done = ['delivered', 'completed', 'failed'].includes(sc.status)
    const origin = pick(PLACES, n)
    const stops = Array.from({ length: sc.stops }, (_, s) => pick(PLACES.filter((p) => p !== origin), n * 3 + s + 1))
    const route = [origin, ...stops]
    const km = route.slice(1).reduce((sum, p, k) => sum + roadKm(route[k], p), 0)
    const callTime = sc.slot ?? pick(['07:30', '08:00', '09:00', '10:00'], n)
    const crewed = !!sc.crew
    const driver = sc.crew === 'driver' ? drivers[sc.driver] : null
    const truck = sc.truck ? trucks[sc.truck] : null
    const ops = pick(opss, n)
    const approved = !['pending'].includes(sc.status) && !sc.rejected && !(sc.clientCancel)
    const gmStatus = sc.rejected ? 'rejected' : approved ? 'approved' : 'pending'
    const createdAt = done || onRoad ? at(phDay(sc.day - 3), '10:00') : ago(60 * (30 + n * 3))
    const reviewedAt = plus(createdAt, 90)
    const assignedAt = plus(createdAt, 240)

    // finished-run timeline
    const start = done ? at(sched, sc.slot) : onRoad ? ago(150) : null
    const pickupAt = start ? plus(start, onRoad ? 50 : 50) : null
    const stopAt = (s) => plus(pickupAt, 60 * (s + 1))
    const lastStopAt = done ? stopAt(sc.stops - 1) : null
    const deliveredAt = done && sc.status !== 'failed' ? lastStopAt : null
    const fleetReturnAt = done ? plus(lastStopAt, 90) : null

    const b = {
      client_id: client.client_id, origin: origin.a, origin_latitude: origin.lat, origin_longitude: origin.lng,
      schedule_date: sched, call_time: callTime, status: sc.status, created_at: createdAt,
      gm_status: gmStatus, ops_status: crewed ? 'assigned' : 'pending',
      required_weight_kg: 0, required_volume_cbm: 0, required_length_cm: 120, stackable_required: n % 3 === 0,
      non_stackable_cargo: false, route_distance_m: Math.round(km * 1000), route_distance_key: routeKey(route),
      truck_type_needed: truck ? truck.model_name : null,
      gm_reviewed_by: gmStatus !== 'pending' ? gm.user_id : null, gm_reviewed_at: gmStatus !== 'pending' ? reviewedAt : null,
      gm_reviewed_role: gmStatus !== 'pending' ? 'general_manager' : null,
      ops_assigned_by: crewed ? ops.user_id : null, ops_assigned_at: crewed ? assignedAt : null, ops_assigned_role: crewed ? 'operations_manager' : null,
      driver_call_time: driver && sc.status === 'assigned' ? '06:00' : null,
      driver_call_date: driver && sc.status === 'assigned' ? sched : null,
      rejection_reason: sc.rejected ?? null,
      cancelled_by: sc.status === 'cancelled' ? (sc.rejected ? gm.user_id : client.user_id) : null,
      cancelled_at: sc.status === 'cancelled' ? plus(createdAt, 180) : null,
      delivered_at: deliveredAt,
      completion_confirmed_by: sc.status === 'completed' && !sc.auto ? client.user_id : null,
      completion_confirmed_role: sc.status === 'completed' && !sc.auto ? 'client' : null,
      completion_confirmed_at: sc.status === 'completed' ? plus(deliveredAt, sc.auto ? 60 * 72 : 60 * 5) : null,
      completion_auto: !!sc.auto,
      completion_reminder_sent_at: sc.status === 'completed' && sc.auto ? plus(deliveredAt, 60 * 48) : null,
      fleet_return_at: fleetReturnAt,
    }
    const bookingId = await ins('bookings', 'booking_id', b)

    // destinations + cargo
    let weight = 0, volume = 0
    const dests = []
    for (const [s, place] of stops.entries()) {
      const destId = await ins('booking_destinations', 'destination_id', {
        booking_id: bookingId, address: place.a, latitude: place.lat, longitude: place.lng, sequence_order: s + 1,
        notes: s === 0 && n % 4 === 0 ? 'Receiving bay at the back; call the warehouse supervisor on arrival.' : null,
      })
      const qty = 20 + ((n + s) % 5) * 10
      const kg = qty * 6, cbm = +(qty * 0.03).toFixed(2)
      weight += kg; volume += cbm
      const itemId = await ins('booking_cargo_items', 'item_id', {
        booking_id: bookingId, destination_id: destId, quantity: qty, weight_kg: kg, volume_cbm: cbm,
        length_cm: 40 + s * 10, width_cm: 30, height_cm: 25,
        commodity_text: pick(COMMODITIES, n + s), product_text: pick(PRODUCTS, n + s), shc_text: 'GEN',
      })
      dests.push({ destId, itemId, qty, place })
    }
    await upd('bookings', 'booking_id', bookingId, { required_weight_kg: weight, required_volume_cbm: +volume.toFixed(2), required_net_weight_kg: Math.round(weight * 0.92) })
    made.push({ bookingId, label: sc.label })
    if (!crewed) continue

    // delivery + crew
    const deliveryStatus = sc.status === 'assigned' ? 'pending' : onRoad ? 'in_transit' : sc.status === 'failed' ? 'failed' : 'delivered'
    const deliveryId = await ins('deliveries', 'delivery_id', {
      booking_id: bookingId, driver_id: driver?.driver_id ?? null, truck_id: truck.truck_id, status: deliveryStatus,
      pickup_time: pickupAt, delivery_time: deliveredAt,
    })
    for (const d of dests) await upd('booking_destinations', 'destination_id', d.destId, { delivery_id: deliveryId })
    if (driver) await ins('driver_assignments', 'assignment_id', { booking_id: bookingId, driver_id: driver.driver_id, assigned_by: ops.user_id, crew_role: 'lead', assigned_at: assignedAt })
    await ins('truck_assignments', 'assignment_id', { booking_id: bookingId, truck_id: truck.truck_id, assigned_by: ops.user_id, assigned_at: assignedAt })
    if (!done) { liveTrucks.add(truck.truck_id); if (driver) liveDrivers.add(driver.driver_id) }

    // one trip
    const tripStatus = done ? 'completed' : onRoad ? 'in_transit' : 'pending'
    const loaded = tripStatus !== 'pending'
    const office = !driver // no driver on the booking: the office recorded the loading
    const depart = start ?? at(sched, callTime)
    const tripId = await ins('booking_trips', 'trip_id', {
      booking_id: bookingId, trip_number: 1, status: tripStatus,
      planned_departure_at: depart, planned_arrival_at: plus(depart, 60 * (1 + sc.stops)), planned_return_at: plus(depart, 60 * (2 + sc.stops)),
      pickup_proof_photo_url: loaded && !office ? FILES.pickup : null, pickup_proof_at: loaded ? pickupAt : null,
      pickup_proof_latitude: loaded ? origin.lat : null, pickup_proof_longitude: loaded ? origin.lng : null,
      pickup_proof_accuracy_m: loaded && !office ? 8 : null, pickup_proof_distance_m: loaded && !office ? 24 : null,
      pickup_confirmed_by: loaded && !office ? driver.driver_id : null,
      pickup_proof_override_reason: loaded && office ? 'Confirmed by the office: warehouse confirmed loading by phone' : null,
    })
    if (loaded) {
      await upd('bookings', 'booking_id', bookingId, { pickup_proof_photo_url: office ? null : FILES.pickup, pickup_proof_at: pickupAt, pickup_proof_latitude: origin.lat, pickup_proof_longitude: origin.lng })
      const src = office ? { source: 'staff', driver_id: null } : { source: 'driver', driver_id: driver.driver_id }
      await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: null, stage: 'arrived', at: plus(pickupAt, -40), ...src })
      await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: null, stage: 'started', at: plus(pickupAt, -30), ...src })
      await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: null, stage: 'finished', at: plus(pickupAt, -4), ...src })
    }
    const failReason = 'Failed — reported by the office: Client refused the delivery: receiver said the PO was cancelled'
    for (const [s, d] of dests.entries()) {
      const stopStatus = done ? (sc.status === 'failed' ? 'failed' : 'delivered') : 'pending'
      const stopDoneAt = done ? stopAt(s) : null
      const stopId = await ins('booking_trip_stops', 'trip_stop_id', {
        trip_id: tripId, destination_id: d.destId, sequence_order: s + 1, status: stopStatus,
        delivered_at: stopDoneAt, planned_arrival_at: onRoad ? plus(NOW, 60 + s * 60) : plus(depart, 60 * (1 + s)),
        proof_photo_url: stopStatus === 'delivered' ? FILES.dropoff : null,
        proof_at: stopDoneAt, proof_latitude: stopStatus === 'delivered' ? d.place.lat : null, proof_longitude: stopStatus === 'delivered' ? d.place.lng : null,
        proof_accuracy_m: stopStatus === 'delivered' ? 9 : null, proof_distance_m: stopStatus === 'delivered' ? 31 : null,
        proof_override_reason: stopStatus === 'failed' ? failReason : null,
        confirmed_by: stopStatus === 'delivered' ? driver.driver_id : null,
      })
      await ins('booking_trip_cargo', 'trip_cargo_id', {
        booking_id: bookingId, trip_id: tripId, trip_stop_id: stopId, item_id: d.itemId, planned_qty: d.qty, loaded_qty: loaded ? d.qty : null,
      })
      if (done) {
        const arr = plus(stopDoneAt, -35)
        await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: stopId, stage: 'arrived', at: arr, source: 'driver', driver_id: driver.driver_id })
        await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: stopId, stage: 'started', at: plus(arr, 5), source: 'driver', driver_id: driver.driver_id })
        if (stopStatus === 'delivered') await ins('stop_milestones', 'milestone_id', { booking_id: bookingId, trip_id: tripId, trip_stop_id: stopId, stage: 'finished', at: plus(stopDoneAt, -3), source: 'driver', driver_id: driver.driver_id })
        await upd('booking_destinations', 'destination_id', d.destId, {
          status: stopStatus, delivered_at: stopStatus === 'delivered' ? stopDoneAt : null,
          proof_photo_url: stopStatus === 'delivered' ? FILES.dropoff : null, proof_at: stopDoneAt,
          proof_override_reason: stopStatus === 'failed' ? failReason : null,
        })
      }
    }

    // return odometer (Fleet Manager), climbing run by run
    if (done) {
      odo[sc.truck] += Math.max(5, Math.round(km * 2))
      const recordedAt = plus(fleetReturnAt, 20)
      await ins('truck_odometer_readings', 'reading_id', {
        truck_id: truck.truck_id, reading_km: odo[sc.truck], kind: 'post_trip', photo_url: FILES.odometer,
        booking_id: bookingId, recorded_by: pick(fleets, n)?.user_id ?? null, recorded_at: recordedAt,
      })
      lastReturn[sc.truck] = recordedAt
    }

    // live position for the map
    if (onRoad && driver) {
      const next = dests[0].place
      for (let k = 12; k >= 0; k--) {
        const g = 0.55 * (1 - k / 13)
        await ins('driver_location_history', 'location_id', {
          driver_id: driver.driver_id, booking_id: bookingId, latitude: origin.lat + (next.lat - origin.lat) * g, longitude: origin.lng + (next.lng - origin.lng) * g,
          accuracy_m: 6 + (k % 5), speed_mps: 9 + (k % 4), heading_deg: 45, recorded_at: plus(NOW, -1 - k * 4),
        })
      }
      await db.query(
        `insert into driver_locations (driver_id, booking_id, latitude, longitude, accuracy_m, speed_mps, heading_deg, recorded_at)
         values ($1,$2,$3,$4,8,11,45,$5)
         on conflict (driver_id) do update set booking_id = excluded.booking_id, latitude = excluded.latitude, longitude = excluded.longitude,
           accuracy_m = 8, speed_mps = 11, heading_deg = 45, recorded_at = excluded.recorded_at`,
        [driver.driver_id, bookingId, origin.lat + (next.lat - origin.lat) * 0.55, origin.lng + (next.lng - origin.lng) * 0.55, ago(1).toISOString()],
      )
      track('driver_locations', driver.driver_id)
    }
  }

  // DBE 111's odometer = its last return reading.
  for (const [k, km] of Object.entries(odo)) {
    if (lastReturn[k]) await upd('trucks', 'truck_id', trucks[k].truck_id, { odometer_km: km, odometer_recorded_at: lastReturn[k] })
  }

  // ------------------------------------------- inspections + statuses (fleet fix)
  // A passing BLOWBAGETS on every vehicle: before departure for the ones out
  // today, now for the rest (after this week's returns).
  for (const [k, t] of Object.entries(trucks)) {
    const out = ['BES', 'FTH'].includes(k)
    await ins('truck_inspections', 'inspection_id', {
      truck_id: t.truck_id, items: ALL_PASS, passed: true, notes: null,
      inspected_by: fleets[0]?.user_id ?? null, inspected_at: out ? ago(200) : NOW, created_at: out ? ago(200) : NOW,
    }, true)
    await upd('trucks', 'truck_id', t.truck_id, { status: liveTrucks.has(t.truck_id) ? 'in_use' : 'available', updated_at: NOW })
  }
  for (const id of liveDrivers) await db.query(`update drivers set status = 'assigned' where driver_id = $1`, [id])

  manifest.counter_before = counterBefore
  manifest.counter_after = await q(`select period, last_value from booking_reference_counters`)

  // ------------------------------------------------------------------ report
  const refs = await q(`select booking_id, reference_number, status from bookings where booking_id = any($1)`, [made.map((m) => m.bookingId)])
  const byId = new Map(refs.map((r) => [r.booking_id, r]))
  console.log('\nBookings:')
  for (const m of made) console.log(`  ${byId.get(m.bookingId)?.reference_number ?? '?'}  ${m.label}`)
  const fleet = await q(`select plate_number, status, odometer_km, last_service_at from trucks where truck_id = any($1) order by plate_number`, [Object.values(trucks).map((t) => t.truck_id)])
  console.log('\nVehicles:'); for (const t of fleet) console.log(`  ${t.plate_number.padEnd(9)} ${t.status.padEnd(10)} ${t.odometer_km} km`)
  console.log('\nRows:'); for (const [t, ids] of Object.entries(manifest.tables)) console.log(`  ${t.padEnd(26)} ${ids.length}`)

  if (DRY) {
    await db.query('ROLLBACK')
    console.log('\nDry run: rolled back.')
    await removeFiles()
  } else {
    await db.query('COMMIT')
    fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2))
    console.log(`\nCommitted. Manifest: ${MANIFEST}`)
  }
} catch (err) {
  await db.query('ROLLBACK')
  console.error('Failed, rolled back:', err.message)
  await removeFiles()
  process.exitCode = 1
} finally {
  db.release()
  await pool.end()
}
