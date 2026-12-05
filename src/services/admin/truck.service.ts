import * as TruckModel from '../../models/admin/truck.model.js'
import * as InspectionModel from '../../models/admin/truck-inspection.model.js'
import { CreateTruckInput, UpdateTruckInput } from '../../types/truck.types.js'
import { logEvent } from '../../lib/log-event.js'
import { conflict, notFound } from '../../lib/http-error.js'
import { TruckModelModel } from '../../models/admin/truck-models.model.js'
import { lastFleetReturnsFor, liveBookingForTruck, liveBookingsForTrucks, type TruckBooking } from '../../lib/driver-reservation.js'
import { isOutOfService } from './fleet-availability.service.js'
import { BookingModel } from '../../models/client/booking.model.js'
import { notifyStage } from '../notification/notification.service.js'
import { listOpenVehicleReportsService, openHeldReportsForTruck } from '../driver/report.service.js'
import type { DriverReport } from '../../types/driver/report.types.js'
import * as MaintenanceModel from '../../models/admin/truck-maintenance.model.js'
import { scheduleOf, returnOdometerDue, assertReadingPlausible } from './truck-maintenance.service.js'
import { serviceStatus, SERVICE_INTERVAL_MONTHS, type ServiceStatus } from '../../lib/service-schedule.js'
import { phDay, asDay } from '../../lib/ph-date.js'
import { registrationStatus, type RegistrationStatus } from '../../lib/registration-expiry.js'
import { requestRegistrationExpiryCheck } from '../notification/registration-expiry.scheduler.js'

/**
 * Attach each vehicle's most recent BLOWBAGETS inspection, and when it last came
 * home. Operations picks from this list, so readiness has to travel with the
 * row — `latest_inspection` is null for a vehicle that has never been inspected,
 * which reads as "not ready".
 *
 * `last_fleet_return_at` travels with it because a pass alone no longer means
 * ready: the clearance expires when the vehicle returns to the yard, so the
 * caller needs both dates to tell a cleared vehicle from one awaiting its
 * re-check. Without it the dropdown would offer vehicles the assignment call
 * then refuses.
 */
async function withLatestInspection<T extends { truck_id: string }>(rows: T[]) {
  type Enriched = T & {
    latest_inspection:    InspectionModel.TruckInspection | null
    last_fleet_return_at: string | null
    last_service_at:      string | null
    service_status:       ServiceStatus
    return_odometer_due:  boolean
    registration_expiry:  string | null
    registration_status:  RegistrationStatus
    /** The booking the vehicle is out on (assigned until back at the yard), shown in Vehicle Management. */
    current_booking:      TruckBooking | null
  }
  if (rows.length === 0) return [] as Enriched[]

  const [latest, returns, onBooking] = await Promise.all([
    InspectionModel.latestByTruck(rows.map((r) => r.truck_id)),
    lastFleetReturnsFor(rows.map((r) => r.truck_id)),
    liveBookingsForTrucks(rows.map((r) => r.truck_id)),
  ])

  const today = phDay()
  return rows.map((row) => {
    const schedule   = scheduleOf(row)
    const lastReturn = returns.get(row.truck_id) ?? null
    return {
      ...row,
      latest_inspection:    latest.get(row.truck_id) ?? null,
      last_fleet_return_at: lastReturn,
      // pg hands a `date` back as a Date at local midnight; send the calendar day.
      last_service_at:      schedule.last_service_at,
      // Fixed for every vehicle, whatever an older row's column still holds.
      service_interval_months: SERVICE_INTERVAL_MONTHS,
      // Routine service, worked out once here so every screen agrees.
      service_status:       serviceStatus(schedule, today),
      // The Fleet Manager still owes the after-delivery odometer.
      return_odometer_due:  returnOdometerDue(row as any, lastReturn),
      registration_expiry:  asDay((row as any).registration_expiry),
      // Expired blocks assignment; worked out here so every screen agrees.
      registration_status:  registrationStatus((row as any).registration_expiry, today),
      current_booking:      onBooking.get(row.truck_id) ?? null,
    }
  }) as Enriched[]
}

export interface PaginatedTrucksMeta {
  total:      number
  page:       number
  limit:      number
  totalPages: number
}

export async function getAllTrucksPaginated(params: {
  page:     number
  limit:    number
  status?:  string | null
  search?:  string | null
  reverse?: boolean
}): Promise<{ data: Awaited<ReturnType<typeof TruckModel.findAllPaginated>>['rows']; meta: PaginatedTrucksMeta }> {
  const page  = Math.max(1, params.page)
  const limit = Math.min(Math.max(1, params.limit), 100)

  const { rows, total } = await TruckModel.findAllPaginated({
    page,
    limit,
    status:   params.status,
    search:   params.search,
    reverse:  params.reverse,
  })

  const totalPages = Math.max(1, Math.ceil(total / limit))

  return {
    data: await withLatestInspection(rows),
    meta: { total, page, limit, totalPages },
  }
}

export async function getAllTrucks() {
  return withLatestInspection(await TruckModel.findAll())
}

/**
 * What a vehicle needs before it can go out — the Maintenance tab, one row per
 * reason. A truck can carry several at once (a failed inspection also sets
 * under_maintenance, for instance).
 *
 *   return_odometer_due — back from a job, the after-delivery odometer is still owed
 *   recheck_due       — back from a job since its last pass: post-trip BLOWBAGETS
 *   never_inspected   — no BLOWBAGETS on record yet
 *   under_maintenance — someone took it out of service
 *   failed_inspection — its latest BLOWBAGETS failed
 *   driver_report     — a driver has an unresolved breakdown/accident open on it
 *
 *   service_*         — routine service overdue / due soon / not set up
 *   registration_*    — registration expired / expiring within a month / no date yet
 *
 * Archived and inactive vehicles are parked, so nothing is owed on them.
 */
export type MaintenanceReason =
  | 'return_odometer_due'
  | 'recheck_due'
  | 'never_inspected'
  | 'under_maintenance'
  | 'failed_inspection'
  | 'driver_report'
  | 'service_overdue'        // past the km or the date — blocked from assignment
  | 'service_due_soon'       // within 10% of the km interval or 7 days
  | 'service_schedule_missing' // no schedule / reading entered yet (older vehicles)
  | 'registration_expired'     // past registration_expiry — blocked from assignment
  | 'registration_expiring'    // expires within one calendar month
  | 'registration_missing'     // no expiry date entered yet (older vehicles)

export async function getMaintenanceQueue() {
  const [trucks, reports] = await Promise.all([
    getAllTrucks(),
    listOpenVehicleReportsService(),
  ])

  const reportsByTruck = new Map<string, DriverReport[]>()
  for (const r of reports) {
    if (!r.truck_id) continue
    const list = reportsByTruck.get(r.truck_id) ?? []
    list.push(r)
    reportsByTruck.set(r.truck_id, list)
  }

  return trucks
    .filter((t: any) => t.status !== 'archived' && t.status !== 'inactive')
    .map((t: any) => {
      const reasons: MaintenanceReason[] = []
      if (t.return_odometer_due) reasons.push('return_odometer_due')
      const latest = t.latest_inspection
      if (!latest) reasons.push('never_inspected')
      // A pass that predates the truck's last homecoming is spent (same rule as isRoadworthy).
      else if (
        latest.passed && t.last_fleet_return_at &&
        new Date(latest.inspected_at).getTime() <= new Date(t.last_fleet_return_at).getTime()
      ) reasons.push('recheck_due')
      if (t.status === 'under_maintenance') reasons.push('under_maintenance')
      if (latest && !latest.passed) reasons.push('failed_inspection')
      const open = reportsByTruck.get(t.truck_id) ?? []
      if (open.length > 0) reasons.push('driver_report')
      const service = t.service_status?.state
      if (service === 'overdue')  reasons.push('service_overdue')
      if (service === 'due_soon') reasons.push('service_due_soon')
      if (service === 'missing')  reasons.push('service_schedule_missing')
      const registration = t.registration_status?.state
      if (registration === 'expired')  reasons.push('registration_expired')
      if (registration === 'expiring') reasons.push('registration_expiring')
      if (registration === 'missing')  reasons.push('registration_missing')
      return { ...t, maintenance_reasons: reasons, open_reports: open }
    })
    .filter((t) => t.maintenance_reasons.length > 0)
}

export async function getTruckById(truckId: string) {
  const truck = await TruckModel.findById(truckId)
  if (!truck) throw new Error('Truck not found')
  const [withInspection] = await withLatestInspection([truck])
  return withInspection
}

function assertBaselinePlausible(input: {
  last_service_at?: string
  last_service_odometer_km?: number
}, odometerKm: number | null | undefined): void {
  if (input.last_service_at && input.last_service_at > phDay()) {
    throw new Error('The last service date cannot be in the future')
  }
  if (input.last_service_odometer_km != null && odometerKm != null && input.last_service_odometer_km > odometerKm) {
    throw new Error('The last service odometer cannot be higher than the current odometer')
  }
}

export async function createTruck(input: CreateTruckInput, actorId?: string | null) {
  assertBaselinePlausible(input, input.odometer_km)
  // No truck id yet, so any existing pairing is "elsewhere".
  if (input.assigned_driver_id) await assertDriverNotAlreadyPaired('', input.assigned_driver_id)

  const result = await TruckModel.create(input)
  if (result && input.odometer_km != null) {
    await MaintenanceModel.insertReading({
      truck_id:    result.truck_id,
      reading_km:  input.odometer_km,
      kind:        'initial',
      photo_url:   input.odometer_photo_url ?? null,
      recorded_by: actorId ?? null,
    })
  }

  logEvent({
    user_id:     actorId,
    log_type:    'vehicle_activity',
    action:      'vehicle_created',
    description: `Vehicle ${input.plate_number} created`,

  })
  if (input.assigned_driver_id) {
    logEvent({
      user_id:     actorId,
      log_type:    'vehicle_activity',
      action:      'vehicle_driver_paired',
      description: `Vehicle ${input.plate_number} paired with driver ${input.assigned_driver_id}`,
    })
  }
  // A registration already inside the month is reminded now, not next hour.
  if (input.registration_expiry) requestRegistrationExpiryCheck()

  return result ? getTruckById(result.truck_id) : result
}

/**
 * Throws unless this driver can be made `truckId`'s regular driver.
 *
 * A driver has one truck and a truck has one driver — the database enforces that
 * with a partial unique index, but a raw constraint violation reaches the fleet
 * manager as a wall of Postgres text. This asks first so the answer names the
 * vehicle they need to unpair.
 */
async function assertDriverNotAlreadyPaired(truckId: string, driverId: string): Promise<void> {
  const existing = await TruckModel.findByAssignedDriver(driverId)
  if (existing && existing.truck_id !== truckId) {
    throw new Error(
      `That driver is already the regular driver of ${existing.plate_number} — ` +
      'unpair that vehicle first, or pick another driver',
    )
  }
}

export async function updateTruck(truckId: string, input: UpdateTruckInput, actorId?: string | null) {
  if (input.assigned_driver_id) {
    await assertDriverNotAlreadyPaired(truckId, input.assigned_driver_id)
  }

  const { odometer_km: initialOdometer, ...fields } = { ...input }
  const settingBaseline = input.last_service_at !== undefined || input.last_service_odometer_km !== undefined
  if (settingBaseline || initialOdometer !== undefined) {
    const current = await TruckModel.findById(truckId)
    if (!current) throw new Error('Truck not found')
    // Once set, the last service moves only through Record Service, and the
    // odometer only through readings — both keep a history this edit would skip.
    if (settingBaseline && current.last_service_at) {
      throw new Error('The last service is already set — use Record Service to log a new one')
    }
    if (initialOdometer !== undefined && current.odometer_km != null) {
      throw new Error('The odometer is already set — it moves with the before and after delivery readings')
    }
    assertBaselinePlausible(input, initialOdometer ?? current.odometer_km)
    if (initialOdometer !== undefined) assertReadingPlausible(current, initialOdometer)
  }

  const statusChange = input.status !== undefined ? await resolveStatusChange(truckId, input.status) : null
  if (statusChange) fields.status = statusChange.write as UpdateTruckInput['status']

  const result = await TruckModel.update(truckId, fields)
  if (initialOdometer !== undefined) {
    await MaintenanceModel.insertReading({
      truck_id: truckId, reading_km: initialOdometer, kind: 'initial', recorded_by: actorId ?? null,
    })
  }

  // Pairing is a fleet decision someone will be asked about later ("why was
  // Juan on that truck?"), so it goes on the record as its own line rather than
  // disappearing into a generic 'updated'.
  if (input.assigned_driver_id !== undefined) {
    logEvent({
      user_id:     actorId,
      log_type:    'vehicle_activity',
      action:      input.assigned_driver_id ? 'vehicle_driver_paired' : 'vehicle_driver_unpaired',
      description: input.assigned_driver_id
        ? `Vehicle ${result?.plate_number ?? truckId} paired with driver ${input.assigned_driver_id}`
        : `Vehicle ${result?.plate_number ?? truckId} unpaired from its regular driver`,
    })
  } else {
    logEvent({
      user_id:     actorId,
      log_type:    'vehicle_activity',
      action:      'vehicle_updated',
      description: `Vehicle ${truckId} updated`,
    })
  }

  if (input.registration_expiry !== undefined) {
    logEvent({
      user_id:     actorId,
      log_type:    'vehicle_activity',
      action:      'vehicle_registration_updated',
      description: `Vehicle ${result?.plate_number ?? truckId} registration valid until ${input.registration_expiry}`,
    })
    // A new date re-arms the reminder; one already inside the month goes out now.
    requestRegistrationExpiryCheck()
  }

  if (statusChange?.changed) {
    const plate = result?.plate_number ?? truckId
    logEvent({
      user_id:     actorId,
      log_type:    'vehicle_activity',
      action:      'vehicle_status_changed',
      description: `Vehicle ${plate} status changed from ${statusChange.from} to ${statusChange.write}` +
        (statusChange.booking ? ` while on booking ${statusChange.booking.reference_number ?? statusChange.booking.booking_id}` : ''),
    })
    if (statusChange.booking && isOutOfService(statusChange.write)) {
      void notifyOutOfService(statusChange.booking, plate, statusChange.write)
    }
  }

  // The booking this change flagged, so the screen can say so.
  const flagged = statusChange?.booking && statusChange.changed && isOutOfService(statusChange.write)
    ? statusChange.booking
    : null
  // Back in service: the breakdown/accident reports still open on it, so the
  // screen can offer to resolve them in the same step (fix 3B).
  const backInService = !!statusChange?.changed && statusChange.from === 'under_maintenance' && !isOutOfService(statusChange.write)
  const reportsToResolve = backInService ? await openHeldReportsForTruck(truckId) : []
  return result ? { ...result, flagged_booking: flagged, reports_to_resolve: reportsToResolve } : result
}

const STATUS_WORDS: Record<string, string> = {
  available:         'Available',
  recheck_due:       'Re-check due',
  in_use:            'In use',
  under_maintenance: 'Under Maintenance',
  inactive:          'Inactive',
}

/**
 * What a requested status change actually writes, given the booking the vehicle
 * is on.
 *
 *   'in_use' / 'available'  belong to the booking lifecycle: assigning reserves a
 *                           vehicle, finishing releases it. Setting them by hand
 *                           on a vehicle that is on a booking would free it for
 *                           a second booking while it is still committed.
 *   'under_maintenance'     is always allowed — before departure or on the road.
 *                           It is how a fault gets reported, and refusing it
 *                           would only teach people to sit on one. The booking
 *                           is flagged and Operations is told.
 *   'inactive'              is refused while on a booking, like archiving: take
 *                           it off the booking first, or use Under Maintenance.
 *   clearing a hold         (out of service → available) on a vehicle still on
 *                           its booking puts it back to 'in_use', not 'available'.
 */
async function resolveStatusChange(truckId: string, requested: string): Promise<{
  from:    string
  write:   string
  changed: boolean
  booking: TruckBooking | null
} | null> {
  const current = await TruckModel.findById(truckId)
  if (!current) throw new Error('Truck not found')
  const from = String(current.status)
  if (requested === from) return { from, write: from, changed: false, booking: null }

  if (requested === 'in_use') {
    throw new Error('In use is set automatically when the vehicle is assigned to a booking')
  }

  const booking = await liveBookingForTruck(truckId)
  if (!booking) return { from, write: requested, changed: true, booking: null }

  const ref = booking.reference_number ?? booking.booking_id
  if (requested === 'under_maintenance') {
    return { from, write: requested, changed: true, booking }
  }
  if (requested === 'inactive') {
    throw new Error(
      `${current.plate_number} is on booking ${ref}. Take it off the booking first, or mark it Under Maintenance.`,
    )
  }
  // 'available' or 'recheck_due' while on a booking.
  if (isOutOfService(from)) {
    // Back in service, and still committed to its booking.
    return { from, write: 'in_use', changed: true, booking }
  }
  throw new Error(
    `${current.plate_number} is on booking ${ref}, so its status follows the booking. ` +
    'To pull it, mark it Under Maintenance.',
  )
}

/** Tell Operations a vehicle on a live booking was pulled. Best effort. */
async function notifyOutOfService(booking: TruckBooking, plate: string, status: string): Promise<void> {
  try {
    const full = await BookingModel.findById(booking.booking_id)
    if (!full) return
    await notifyStage('vehicle_out_of_service', full, {
      vehicleLabel: plate,
      statusLabel:  STATUS_WORDS[status] ?? status,
      onTheRoad:    booking.status !== 'assigned',
    })
  } catch (err) {
    console.error('[truck] failed to notify out-of-service vehicle', booking.booking_id, err)
  }
}

export async function archiveTruck(truckId: string, actorId?: string | null) {
  const truck = await TruckModel.findById(truckId)
  if (!truck) throw new Error(`No truck found with ID: ${truckId}`)
  // Asked of the booking, not the status: a vehicle put Under Maintenance while
  // on a booking no longer reads 'in_use', but it is still on that booking.
  const booking = truck.status === 'in_use' ? true : await liveBookingForTruck(truckId)
  if (booking) {
    const ref = booking === true ? '' : ` ${booking.reference_number ?? booking.booking_id}`
    throw new Error(`${truck.plate_number} is on booking${ref} — take it off the booking, or archive it once it is back in the yard`)
  }

  const result = await TruckModel.archive(truckId)
  // Only reachable if a booking took the vehicle between the read and the write.
  if (!result) {
    throw new Error(`${truck.plate_number} is out on a booking — archive it once it is back in the yard`)
  }

  logEvent({
    user_id:     actorId,
    log_type:    'vehicle_activity',
    action:      'vehicle_archived',
    description: truck.assigned_driver_id
      ? `Vehicle ${truck.plate_number} archived and unpaired from its regular driver`
      : `Vehicle ${truck.plate_number} archived`,
  })

  return result
}

/**
 * Undo an archive (user 2026-11-18): the vehicle comes back as Available.
 * Fleet systems (Samsara, Motive) unarchive the same way: the record and its
 * history were never deleted. Its service, registration and inspection checks
 * still decide whether it can be assigned; its regular driver is not re-paired.
 * Refused when another current vehicle has the same plate, or its model is
 * still archived (restore the model first).
 */
export async function restoreTruck(truckId: string, actorId?: string | null) {
  const truck = await TruckModel.findArchivedById(truckId)
  if (!truck) throw notFound('This vehicle is not archived (it may have been restored already).')

  if (await TruckModel.activeWithPlate(truck.plate_number, truckId)) {
    throw conflict(`Another vehicle with plate ${truck.plate_number} is already in the fleet, so this one can't be restored.`)
  }
  if (truck.model_id) {
    const model = await TruckModelModel.findById(truck.model_id)
    if (model?.archived_at) {
      throw conflict(`Its model ${model.name} is archived. Restore the model first, then this vehicle.`)
    }
  }

  const result = await TruckModel.restore(truckId)
  if (!result) throw conflict('This vehicle was restored a moment ago.')

  logEvent({
    user_id:     actorId,
    log_type:    'vehicle_activity',
    action:      'vehicle_restored',
    description: `Vehicle ${truck.plate_number} restored from the archive`,
  })
  return result
}
