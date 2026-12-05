import { supabase } from '../../lib/supabase.js'
import {
  reconcileDriverStatus,
  awaitingFleetReturn,
  truckAwaitingFleetReturn,
  lastFleetReturnFor,
} from '../../lib/driver-reservation.js'
import { driverCalendarAllows } from '../driver/availability.service.js'
import type { BlowbagetsItems } from '../../types/client/booking.types.js'
import { VEHICLE_INCIDENTS } from '../../types/driver/report.types.js'
import { bookingReportFlags } from '../driver/report-clearance.service.js'
import { logSystem } from '../../lib/log-system.js'
import { assertServiceNotOverdue, assertReturnOdometerRecorded } from './truck-maintenance.service.js'
import * as TruckModel from '../../models/admin/truck.model.js'
import { phDay } from '../../lib/ph-date.js'
import { registrationStatus } from '../../lib/registration-expiry.js'

/**
 * Availability rules shared by the assignment flow and the booking lifecycle.
 *
 * Two pools gate what operations can pick:
 *   - drivers  — only those who have switched themselves to 'available' in the
 *                mobile app. A new driver starts 'unavailable' and opts in.
 *   - vehicles — only those whose MOST RECENT BLOWBAGETS inspection passed AND
 *                was recorded since the vehicle last came home. The fleet
 *                manager records inspections in Vehicle Management, and a pass
 *                clears the vehicle for one job: it expires the moment the
 *                truck returns to the yard, so every booking is preceded by a
 *                fresh check.
 *
 * Assigning reserves both (driver -> 'assigned', truck -> 'in_use'). They are
 * released (driver -> 'available', truck -> 'available', then 'recheck_due') only
 * when the vehicle is confirmed back at the 8338 parking, or when the booking is
 * cancelled. Finishing the last drop-off does NOT release them (2026-11-24).
 */

export interface TruckInspectionRow {
  inspection_id: string
  truck_id:      string
  items:         BlowbagetsItems
  passed:        boolean
  notes:         string | null
  inspected_by:  string | null
  inspected_at:  string
  created_at:    string
}

/** The latest inspection for each of the given trucks (missing = never inspected). */
export async function latestInspectionsFor(truckIds: string[]): Promise<Map<string, TruckInspectionRow>> {
  const byTruck = new Map<string, TruckInspectionRow>()
  if (truckIds.length === 0) return byTruck

  const { data, error } = await supabase
    .from('truck_inspections')
    .select('*')
    .in('truck_id', truckIds)
    .order('inspected_at', { ascending: false })

  if (error) throw error
  // Rows arrive newest-first, so the first row seen per truck is the latest.
  for (const row of (data ?? []) as TruckInspectionRow[]) {
    if (!byTruck.has(row.truck_id)) byTruck.set(row.truck_id, row)
  }
  return byTruck
}

export async function latestInspectionFor(truckId: string): Promise<TruckInspectionRow | null> {
  return (await latestInspectionsFor([truckId])).get(truckId) ?? null
}

/**
 * Statuses a person sets to take a vehicle off the road. Unlike 'in_use' and
 * 'available', which the booking lifecycle manages, these are a judgement call
 * and nothing automatic may overwrite them.
 */
export const OUT_OF_SERVICE_STATUSES = ['under_maintenance', 'inactive', 'archived'] as const

export function isOutOfService(status: string | null | undefined): boolean {
  return !!status && (OUT_OF_SERVICE_STATUSES as readonly string[]).includes(status)
}

const OUT_OF_SERVICE_WORDS: Record<string, string> = {
  under_maintenance: 'under maintenance',
  inactive:          'inactive',
  archived:          'archived',
}

/** Throws when the vehicle has been taken out of service. */
export async function assertTruckInService(truckId: string): Promise<void> {
  const { data, error } = await supabase
    .from('trucks')
    .select('plate_number, status')
    .eq('truck_id', truckId)
    .maybeSingle()
  if (error) throw error
  if (data && isOutOfService(data.status)) {
    throw new Error(
      `${data.plate_number} is ${OUT_OF_SERVICE_WORDS[data.status] ?? data.status} and cannot be assigned — choose another vehicle`,
    )
  }
}

/**
 * Throws when the vehicle on this booking was taken out of service, so the
 * driver cannot load it. Operations has been told and picks another vehicle.
 * A booking with no fleet vehicle (vendor-supplied) passes.
 */
export async function assertBookingVehicleInService(bookingId: string): Promise<void> {
  const { truck_id } = await crewOnBooking(bookingId)
  if (!truck_id) return
  const { data, error } = await supabase
    .from('trucks')
    .select('plate_number, status')
    .eq('truck_id', truck_id)
    .maybeSingle()
  if (error) throw error
  if (data && isOutOfService(data.status)) {
    throw new Error(
      `${data.plate_number} was taken out of service by the Fleet Manager. Do not load it — ` +
      'wait for Operations to assign another vehicle.',
    )
  }
}

/**
 * What still stops a paused delivery's vehicle from going back on the road, as
 * one sentence for the office, or null when nothing does. A problem is:
 *   - the vehicle is out of service: the breakdown hold, a failed inspection, or
 *     a Fleet Manager's Under Maintenance / Inactive;
 *   - or it is back in service but a breakdown / accident report on it that said
 *     the trip can't continue is still open (the defect isn't closed).
 * The way out is the same as for any unsafe vehicle (a DVIR defect marked unsafe
 * in Samsara or Motive): the Fleet Manager inspects it, puts it back in service
 * and resolves the report, or Operations replaces the vehicle while the delivery
 * is paused. A vendor-supplied vehicle has no fleet record: its open report
 * holds it instead, until it is replaced or the vendor confirms it fixed.
 */
export async function pausedVehicleProblem(bookingId: string): Promise<string | null> {
  const { truck_id } = await crewOnBooking(bookingId)
  // A vendor vehicle has no fleet record: an open "can't continue" breakdown or
  // accident report on this booking holds it until the booking runs on another
  // vehicle or the vendor's confirmation is recorded (fix 2F, same rule as Resolve).
  if (!truck_id) return (await bookingReportFlags([bookingId])).get(bookingId)?.vendor_vehicle_hold?.message ?? null
  const { data, error } = await supabase
    .from('trucks')
    .select('plate_number, status, maintenance_reason')
    .eq('truck_id', truck_id)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  if (isOutOfService(data.status)) {
    const why = data.maintenance_reason === 'breakdown' || data.maintenance_reason === 'accident'
      ? `is held for the ${data.maintenance_reason}`
      : `is ${OUT_OF_SERVICE_WORDS[data.status] ?? data.status}`
    return `${data.plate_number} ${why}. The Fleet Manager has to inspect it and put it back in service, or replace the vehicle first.`
  }

  const { count, error: reportError } = await supabase
    .from('driver_reports')
    .select('report_id', { count: 'exact', head: true })
    .eq('truck_id', truck_id)
    .neq('status', 'resolved')
    .in('incident_type', VEHICLE_INCIDENTS)
    .or('trip_can_continue.is.null,trip_can_continue.eq.false')
  if (reportError) throw reportError
  if ((count ?? 0) > 0) {
    return `${data.plate_number} has an open breakdown or accident report that says the trip can't continue. ` +
      'The Fleet Manager has to resolve it in Reports, or replace the vehicle first.'
  }
  return null
}

/** Throws (409) when the paused delivery's vehicle still has a problem. */
export async function assertPausedVehicleFit(bookingId: string): Promise<void> {
  const problem = await pausedVehicleProblem(bookingId)
  if (problem) throw new Error(`Cannot end the pause: ${problem}`)
}

/**
 * Throws when the vehicle's registration has expired, or will have by `onDay`
 * (`YYYY-MM-DD`, the delivery day; today when not given) — it cannot legally go
 * on the road. A vehicle with no date entered yet (one from before the field
 * existed) is flagged on Maintenance but not blocked, so operations do not stop
 * while the dates are filled in.
 */
export async function assertRegistrationValid(truckId: string, onDay?: string | null): Promise<void> {
  const { data, error } = await supabase
    .from('trucks')
    .select('plate_number, registration_expiry')
    .eq('truck_id', truckId)
    .maybeSingle()
  if (error) throw error
  if (!data) return

  const today = phDay()
  const day   = onDay && onDay > today ? onDay : today
  const { state, expires_on } = registrationStatus(data.registration_expiry, day)
  if (state !== 'expired') return

  throw new Error(
    expires_on! < today
      ? `The registration of ${data.plate_number} expired on ${expires_on} — renew it and enter the new date in Vehicle Management before it can be assigned`
      : `The registration of ${data.plate_number} expires on ${expires_on}, before this delivery on ${day} — renew it first or choose another vehicle`,
  )
}

/** Throws unless the truck's latest BLOWBAGETS inspection is a pass. */
export async function assertTruckPassedInspection(truckId: string): Promise<void> {
  const latest = await latestInspectionFor(truckId)
  if (!latest) {
    throw new Error('This vehicle has not been inspected yet — the Fleet Manager must run a BLOWBAGETS check before it can be assigned')
  }
  if (!latest.passed) {
    throw new Error('This vehicle failed its last BLOWBAGETS inspection and cannot be assigned until it passes a re-check')
  }
}

/**
 * Throws unless the vehicle can be put on this booking. `currentTruckId` is the
 * vehicle already on it, which stays valid while the assignment is edited.
 *
 * The mirror of `assertDriverAssignable`, and it exists for the same reason: a
 * booking is completed when the cargo is off, but the truck is still at the last
 * drop-off until someone confirms it is back in the 8338 lot. Since 2026-11-24
 * `trucks.status` stays 'in_use' until that confirmation (only the fleet return
 * calls `releaseCrew`), but no assignment path reads that column, and vehicles
 * released before then may still say 'available'. So the booking is asked.
 */
export async function assertTruckAssignable(
  truckId: string,
  currentTruckId?: string | null,
  onDay?: string | null,
): Promise<void> {
  // Checked before the "already on this booking" exemption: a vehicle taken out
  // of service has to come off its booking, not be kept on it by a re-save.
  await assertTruckInService(truckId)
  // Same for an expired registration: it is not road-legal on the delivery day.
  await assertRegistrationValid(truckId, onDay)
  await assertTruckPassedInspection(truckId)
  // Past its routine service (km or date, whichever came first): it stays in
  // the yard until the service is recorded.
  await assertServiceNotOverdue(truckId)

  if (truckId === currentTruckId) return

  const unreturned = await truckAwaitingFleetReturn(truckId)
  if (unreturned) {
    throw new Error(
      `This vehicle has not been confirmed back in the 8338 parking lot for booking ` +
      `${unreturned.reference_number ?? unreturned.booking_id} — it cannot be assigned until it is returned`,
    )
  }

  // Back from its last job: the return odometer is owed before the next one,
  // so every job is metered. (This used to block the BLOWBAGETS inspection.)
  const truck = await TruckModel.findById(truckId)
  if (truck) await assertReturnOdometerRecorded(truck)

  await assertInspectedSinceLastReturn(truckId)
}

/**
 * Throws unless the vehicle has passed a BLOWBAGETS check since it last came
 * home.
 *
 * A pass is not permanent. It clears the vehicle for the job in front of it, and
 * a truck that has just done a run has been loaded, driven and unloaded since
 * anyone last looked at its brakes. So the clearance expires on return, and the
 * fleet manager inspects it again before it goes out.
 *
 * A vehicle that has never been out is unaffected — there is no return to be
 * newer than, so its first passing inspection stands.
 */
async function assertInspectedSinceLastReturn(truckId: string): Promise<void> {
  const lastReturn = await lastFleetReturnFor(truckId)
  if (!lastReturn) return

  const latest = await latestInspectionFor(truckId)
  // `assertTruckPassedInspection` has already established there is a passing
  // one; this only asks whether it is recent enough.
  if (latest && latest.inspected_at > lastReturn) return

  throw new Error(
    'This vehicle has been back in the yard since its last BLOWBAGETS check — ' +
    'the Fleet Manager must inspect it again before it can be assigned',
  )
}

/**
 * States that stop a driver working whatever their calendar says. Everything
 * else — including the legacy 'available'/'unavailable' left over from the old
 * on/off switch — means "not stopped", and the calendar decides from there.
 */
const BLOCKING_DRIVER_STATUSES: Record<string, string> = {
  assigned: 'is already out on another delivery',
  on_leave: 'is on leave',
  inactive: 'has been deactivated',
}

/**
 * Throws unless the driver can be put on this booking. `currentDriverId` is the
 * driver already on it, who stays valid while the assignment is edited (they
 * read as 'assigned', which would otherwise block them).
 *
 * Three things have to hold, and the last is the driver's own word: nothing has
 * stopped them working at all, they are not still holding a vehicle from a
 * finished booking, and they ticked this booking's day on their calendar. The
 * tick is the whole opt-in — a driver who ticked nothing can be assigned
 * nothing.
 */
/**
 * Throws when the driver's license has expired, or will have by `onDay` (the
 * delivery day; today when not given) — they cannot legally drive it. Same
 * rule as a vehicle's registration, and checked for the second driver too: on
 * a long run they take the wheel. A license with no date (pre-dating the field)
 * is not blocked.
 */
export async function assertLicenseValid(driverId: string, onDay?: string | null): Promise<void> {
  const { data, error } = await supabase
    .from('drivers')
    .select('license_expiry, is_external, users ( first_name, last_name )')
    .eq('driver_id', driverId)
    .maybeSingle()
  if (error) throw error
  if (!data?.license_expiry || data.is_external) return

  const today   = phDay()
  const day     = onDay && String(onDay).slice(0, 10) > today ? String(onDay).slice(0, 10) : today
  const expires = String(data.license_expiry).slice(0, 10)
  // Valid through its expiry date.
  if (expires >= day) return

  const u    = Array.isArray((data as any).users) ? (data as any).users[0] : (data as any).users
  const name = [u?.first_name, u?.last_name].filter(Boolean).join(' ') || 'This driver'
  throw new Error(
    expires < today
      ? `${name}'s driver's license expired on ${expires}. Record the renewed license in User Management before assigning them`
      : `${name}'s driver's license expires on ${expires}, before this delivery on ${day}. Record the renewal first or choose another driver`,
  )
}

export async function assertDriverAssignable(
  driverId: string,
  currentDriverId?: string | null,
  scheduleDate?: string | null,
): Promise<void> {
  // Before the "already on this booking" exemption, like a vehicle's
  // registration: re-saving the crew must not keep an expired license on it.
  await assertLicenseValid(driverId, scheduleDate)
  if (driverId === currentDriverId) return

  const { data, error } = await supabase
    .from('drivers')
    .select('status, is_external')
    .eq('driver_id', driverId)
    .maybeSingle()

  if (error) throw error
  if (!data) throw new Error(`Driver with ID ${driverId} not found`)

  // An external driver belongs to a vendor, not the fleet. They are filtered out
  // of the picker already, but this is the gate that a hand-crafted driver_id
  // has to get past — and the company path's guarantees (a vetted licence, a
  // ticked calendar, BLOWBAGETS on the paired vehicle) do not apply to them.
  if (data.is_external) {
    throw new Error('This is a vendor-supplied driver and cannot be assigned as a company driver')
  }

  // Checked first so the refusal names the real reason: a driver who finished a
  // delivery but has not brought the vehicle back is still 'assigned' (only the
  // fleet-return confirmation frees them), and "already out on another
  // delivery" would hide that the return is what is missing. Ticking today
  // changes nothing while the truck is still out — one driver, one booking,
  // until it is home.
  const unreturned = await awaitingFleetReturn(driverId)
  if (unreturned) {
    throw new Error(
      `This driver has not confirmed the vehicle's return to the 8338 parking lot for booking ` +
      `${unreturned.reference_number ?? unreturned.booking_id} — they cannot take another booking until it is back`,
    )
  }

  // A driver still flagged 'assigned' from a delivery that no longer exists is
  // not busy, just stuck — clear that before it reads as a refusal and quietly
  // keeps them out of the pool for good.
  const status  = await reconcileDriverStatus(driverId, data.status)
  const blocked = BLOCKING_DRIVER_STATUSES[status]
  if (blocked) throw new Error(`This driver ${blocked} and cannot be assigned`)

  if (!(await driverCalendarAllows(driverId, scheduleDate))) {
    throw new Error(
      `This driver did not mark ${String(scheduleDate).slice(0, 10)} as a day they can work — they can only be assigned to days they ticked on their calendar`,
    )
  }
}

async function setDriverStatus(driverId: string, status: string): Promise<void> {
  const { error } = await supabase.from('drivers').update({ status, updated_at: new Date().toISOString() }).eq('driver_id', driverId)
  if (error) throw error
}

/**
 * Reserve or release a vehicle. Never overwrites an out-of-service status: a
 * Fleet Manager's maintenance hold must outlive the booking it interrupted, and
 * only clearing it (or a passing inspection) puts the vehicle back.
 */
async function setTruckStatus(truckId: string, status: string): Promise<void> {
  const { error } = await supabase
    .from('trucks')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('truck_id', truckId)
    .not('status', 'in', `(${OUT_OF_SERVICE_STATUSES.join(',')})`)
  if (error) throw error
}

/**
 * Take the driver + vehicle out of the pool for the duration of the delivery.
 * `secondDriverId` is the optional company second driver, reserved the same way.
 */
export async function reserveCrew(
  driverId:       string | null,
  truckId:        string | null,
  secondDriverId: string | null = null,
): Promise<void> {
  if (driverId)       await setDriverStatus(driverId, 'assigned')
  if (secondDriverId) await setDriverStatus(secondDriverId, 'assigned')
  if (truckId)        await setTruckStatus(truckId, 'in_use')

  // These silently change who is available. When a booking cannot be staffed,
  // this pair of events is the trail that explains why.
  // A status side effect of assigning / finishing (the person's act is the
  // booking's own audit row), so it goes to the system log.
  logSystem({
    log_level:  'info',
    event_type: 'db_event',
    source:     'fleet-availability',
    message:    `Reserved driver ${driverId ?? '—'}${secondDriverId ? ` + second driver ${secondDriverId}` : ''} / vehicle ${truckId ?? '—'}`,
    metadata:   { action: 'driver_vehicle_reserved' },
  })
}

/**
 * Put the vehicle back in the pool and take the driver off the booking.
 *
 * The driver always lands back on 'available', which now means only "not
 * reserved" — the calendar, not this column, decides what they can be given
 * next. It used to matter whether they had actually driven: finishing a delivery
 * dropped them to 'unavailable' so they had to flip their switch back on before
 * being re-assigned. With the switch gone there is nothing to flip back, and
 * leaving them 'unavailable' would just be a word nothing reads. A driver who
 * does not want the next day's work says so by not ticking the day.
 */
export async function releaseCrew(
  driverId:       string | null,
  truckId:        string | null,
  secondDriverId: string | null = null,
): Promise<void> {
  if (driverId)       await setDriverStatus(driverId, 'available')
  if (secondDriverId) await setDriverStatus(secondDriverId, 'available')
  if (truckId)        await setTruckStatus(truckId, 'available')

  // A status side effect of assigning / finishing (the person's act is the
  // booking's own audit row), so it goes to the system log.
  logSystem({
    log_level:  'info',
    event_type: 'db_event',
    source:     'fleet-availability',
    message:    `Released driver ${driverId ?? '—'}${secondDriverId ? ` + second driver ${secondDriverId}` : ''} / vehicle ${truckId ?? '—'}`,
    metadata:   { action: 'driver_vehicle_released' },
  })
}

export interface CrewOnBooking {
  driver_id:        string | null
  truck_id:         string | null
  /**
   * The COMPANY second driver, if any — the one reserveCrew/releaseCrew manage.
   * deliveries.second_driver_id is set on the vendor path too, but a vendor
   * driver is left out here, exactly as the main vendor driver is
   * (deliveries.driver_id is NULL for them): subcontractors never enter the
   * company reservation state machine.
   */
  second_driver_id: string | null
}

/** The crew currently recorded on a booking, if any. */
/**
 * The plate and the main driver's name on a booking's latest delivery, for
 * notifications about the vehicle. A vendor vehicle has no truck row, so its
 * typed plate is used.
 */
export async function crewNamesOnBooking(
  bookingId: string,
): Promise<{ plateNumber: string | null; vehicleName: string | null; driverName: string | null }> {
  const { data, error } = await supabase
    .from('deliveries')
    .select(`vendor_vehicle_plate,
      trucks ( plate_number, truck_models ( name, vehicle_type ) ),
      drivers!deliveries_driver_id_fkey ( users ( first_name, last_name ) )`)
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !data) return { plateNumber: null, vehicleName: null, driverName: null }

  const row: any  = data
  const one       = (v: any) => (Array.isArray(v) ? v[0] : v)
  const truck     = one(row.trucks)
  const model     = one(truck?.truck_models)
  const user      = one(one(row.drivers)?.users)
  const name      = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim()
  return {
    plateNumber: truck?.plate_number ?? row.vendor_vehicle_plate ?? null,
    vehicleName: model?.name ?? model?.vehicle_type ?? null,
    driverName:  name || null,
  }
}

export async function crewOnBooking(bookingId: string): Promise<CrewOnBooking> {
  const { data, error } = await supabase
    .from('deliveries')
    .select('driver_id, truck_id, second_driver_id, second_driver:drivers!deliveries_second_driver_id_fkey ( is_external )')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw error

  const row: any = data
  const second   = Array.isArray(row?.second_driver) ? row.second_driver[0] : row?.second_driver
  return {
    driver_id:        row?.driver_id ?? null,
    truck_id:         row?.truck_id ?? null,
    second_driver_id: row?.second_driver_id && second?.is_external !== true ? row.second_driver_id : null,
  }
}
