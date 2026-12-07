import * as InspectionModel from '../../models/admin/truck-inspection.model.js'
import * as TruckModel from '../../models/admin/truck.model.js'
import { logEvent } from '../../lib/log-event.js'
import type { BlowbagetsItems } from '../../types/client/booking.types.js'
import { liveBookingForTruck } from '../../lib/driver-reservation.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { notifyStage } from '../notification/notification.service.js'
import { openHeldReportsForTruck, type HeldReportSummary } from '../driver/report.service.js'
import { supabase } from '../../lib/supabase.js'
import { badRequest, notFound } from '../../lib/http-error.js'
import { putFile, fileSha256, isFileRef, keyOf } from '../../lib/storage.js'
import { stampProofPhoto } from '../../lib/proof-stamp.js'
import { logSystemThrottled } from '../../lib/log-system.js'

// The ten items of the BLOWBAGETS mnemonic. Battery and Brakes both start with
// B, so the keys — not the letters — are the stable identifiers.
//
// The last S, Self, is the driver's own fitness: the inspector can't answer it
// for whoever drives that day, so it is not part of the vehicle's inspection
// (user 2026-11-28). The driver answers it at Start Navigation
// (start-delivery.service). Older inspections still carry a `self` value.
export const BLOWBAGETS_KEYS: (keyof BlowbagetsItems)[] = [
  'battery', 'lights', 'oil', 'water', 'brakes', 'air', 'gas', 'engine', 'tires',
]

const ITEM_LABELS: Record<string, string> = {
  battery: 'Battery', lights: 'Lights', oil: 'Oil', water: 'Water', brakes: 'Brakes',
  air: 'Air', gas: 'Gas', engine: 'Engine', tires: 'Tires',
}

export interface RecordInspectionInput {
  items:   BlowbagetsItems
  notes?:  string | null
  /** One proof photo per vehicle item, each uploaded first through uploadInspectionPhoto. */
  photos?: InspectionModel.InspectionPhoto[]
}

/**
 * Every item's photo is stored under its vehicle, so a photo uploaded for one
 * truck can't be sent with another truck's inspection.
 */
function photoFolder(truckId: string): string {
  return `truck_inspections/${truckId}`
}

async function inspectorName(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null
  const { data } = await supabase.from('users').select('first_name, last_name').eq('user_id', userId).maybeSingle()
  const name = data ? `${data.first_name ?? ''} ${data.last_name ?? ''}`.trim() : ''
  return name || null
}

/**
 * One BLOWBAGETS item's proof photo (user 2026-12-07: a photo per letter, Self
 * excepted). The time, plate, item and inspector are burned into the picture on
 * the server, as with the drivers' proof photos, so the record can't be edited
 * on the phone or passed off as another day's. A stamp that fails to render
 * stores the original: the inspection decides whether the vehicle can work, and
 * losing it over a drawing error is worse than a plain picture.
 */
export async function uploadInspectionPhoto(
  truckId: string,
  item: string,
  file: { buffer: Buffer; mimetype: string },
  actorId?: string | null,
): Promise<{ url: string; stamped: boolean }> {
  if (!(BLOWBAGETS_KEYS as string[]).includes(item)) throw badRequest('Choose which BLOWBAGETS item this photo is for.')
  const truck = await TruckModel.findById(truckId)
  if (!truck) throw notFound('Truck not found')

  let buffer  = file.buffer
  let stamped = false
  try {
    buffer = await stampProofPhoto(file.buffer, {
      takenAt:    new Date(),
      plate:      truck.plate_number,
      stopLabel:  `BLOWBAGETS · ${ITEM_LABELS[item].toUpperCase()}`,
      driverName: await inspectorName(actorId),
      nameLabel:  'Inspected by',
    })
    stamped = true
  } catch (err) {
    console.error('[inspection-photo] stamping failed, storing the original', err)
    logSystemThrottled('inspection-photo.render', 60_000, {
      log_level:  'error',
      event_type: 'server_error',
      source:     'inspection-photo.render',
      message:    `Inspection photo stamp failed; original stored unstamped: ${(err as Error)?.message ?? String(err)}`,
    })
  }

  const ext = stamped ? 'jpg' : (file.mimetype.split('/')[1] ?? 'jpg').replace('jpeg', 'jpg')
  const result = await putFile(buffer, { folder: photoFolder(truckId), ext })
  return { url: result.ref, stamped }
}

/**
 * The inspection's photos, checked: exactly one per vehicle item, each one
 * uploaded for THIS vehicle, and no picture used for two items (compared by
 * content, so re-uploading the same file under a new name is caught too).
 */
async function checkedPhotos(
  truckId: string,
  photos: InspectionModel.InspectionPhoto[] | undefined,
): Promise<InspectionModel.InspectionPhoto[]> {
  const byItem = new Map<string, string>()
  for (const p of photos ?? []) {
    if (!(BLOWBAGETS_KEYS as string[]).includes(p.item)) continue
    if (byItem.has(p.item)) throw badRequest(`${ITEM_LABELS[p.item]} has more than one photo. Keep one.`)
    byItem.set(p.item, p.url)
  }

  const missing = BLOWBAGETS_KEYS.filter((key) => !byItem.has(key))
  if (missing.length > 0) {
    throw badRequest(`Add a photo for every item. Missing: ${missing.map((k) => ITEM_LABELS[k]).join(', ')}.`)
  }

  const prefix = `${photoFolder(truckId)}/`
  for (const [item, url] of byItem) {
    if (!isFileRef(url) || !keyOf(url).startsWith(prefix)) {
      throw badRequest(`The ${ITEM_LABELS[item]} photo was not taken for this vehicle. Take it again.`)
    }
  }

  const hashes = await Promise.all([...byItem].map(async ([item, url]) => ({ item, hash: await fileSha256(url) })))
  const unreadable = hashes.filter((h) => !h.hash)
  if (unreadable.length > 0) {
    throw badRequest(`The ${unreadable.map((h) => ITEM_LABELS[h.item]).join(', ')} photo could not be found. Take it again.`)
  }
  const seen = new Map<string, string>()
  for (const { item, hash } of hashes) {
    const first = seen.get(hash!)
    if (first) throw badRequest(`${ITEM_LABELS[first]} and ${ITEM_LABELS[item]} have the same photo. Each item needs its own.`)
    seen.set(hash!, item)
  }

  return BLOWBAGETS_KEYS.map((key) => ({ item: key, url: byItem.get(key)! }))
}

/**
 * Record a fleet manager's inspection of a vehicle. The inspection passes only
 * when every item is ticked; a single fault fails it, and a failed vehicle drops
 * out of the operations selection list until it passes a re-check.
 *
 * The odometer is no longer taken here. It is its own record (Update Odometer,
 * truck-maintenance.service): set at creation, owed when the vehicle comes back from
 * a job, and updatable whenever the Fleet Manager or Company Administrator reads
 * it, so a re-check before a resumed multi-trip run needs no new reading.
 */
export async function recordInspection(
  truckId: string,
  input: RecordInspectionInput,
  actorId?: string | null,
) {
  const truck = await TruckModel.findById(truckId)
  if (!truck) throw notFound('Truck not found')

  const photos = await checkedPhotos(truckId, input.photos)

  const items  = Object.fromEntries(
    BLOWBAGETS_KEYS.map((key) => [key, input.items[key] === true]),
  ) as unknown as BlowbagetsItems
  const passed = BLOWBAGETS_KEYS.every((key) => items[key])

  const inspection = await InspectionModel.create({
    truck_id:     truckId,
    items,
    passed,
    notes:        input.notes ?? null,
    photos,
    inspected_by: actorId ?? null,
  })

  // A failed inspection also takes the vehicle out of service so it can't be
  // picked through any other path; a pass returns it to the pool unless it is
  // currently out on a delivery. 'recheck_due' is the hold a vehicle is put on
  // when it comes back from a job, and this pass is the re-check that lifts it.
  //
  // Either way the vehicle may already be on a booking. A fail then pulls it off
  // the road like a manual Under Maintenance would, so Operations is told; a pass
  // puts it back to 'in_use', since it is still committed to that booking.
  const onBooking = !passed || truck.status === 'under_maintenance' || truck.status === 'recheck_due'
    ? await liveBookingForTruck(truckId)
    : null
  if (!passed && truck.status !== 'archived') {
    await TruckModel.update(truckId, { status: 'under_maintenance' })
    if (onBooking && truck.status !== 'under_maintenance') {
      void BookingModel.findById(onBooking.booking_id).then((full) => full && notifyStage('vehicle_out_of_service', full, {
        vehicleLabel: truck.plate_number,
        statusLabel:  'Under Maintenance after a failed BLOWBAGETS inspection',
        onTheRoad:    onBooking.status !== 'assigned',
      })).catch((err) => console.error('[inspection] failed to notify out-of-service vehicle', truckId, err))
    }
  } else if (passed && (truck.status === 'under_maintenance' || truck.status === 'recheck_due')) {
    await TruckModel.update(truckId, { status: onBooking ? 'in_use' : 'available' })
  }
  // A pass that lifted Under Maintenance: the breakdown/accident reports still
  // open on it, so the screen can offer to resolve them now (fix 3B).
  const reportsToResolve: HeldReportSummary[] = passed && truck.status === 'under_maintenance'
    ? await openHeldReportsForTruck(truckId)
    : []

  const failed = BLOWBAGETS_KEYS.filter((key) => !items[key])
  logEvent({
    user_id:     actorId,
    log_type:    'vehicle_activity',
    action:      passed ? 'vehicle_inspection_passed' : 'vehicle_inspection_failed',
    description: passed
      ? `BLOWBAGETS inspection passed for vehicle ${truck.plate_number}`
      : `BLOWBAGETS inspection failed for vehicle ${truck.plate_number} (${failed.join(', ')})`,
  })

  return { ...inspection, reports_to_resolve: reportsToResolve }
}

export function getInspectionHistory(truckId: string) {
  return InspectionModel.listForTruck(truckId)
}
