import { Request, Response } from 'express'

/**
 * Driving shifts were retired on 2026-11-21 ("I'm taking the wheel" is gone from
 * the app) and their tables were dropped on 2026-11-30. These two endpoints stay
 * so an app version that still calls them gets a normal answer instead of a 404
 * its offline queue would keep retrying. Nothing is stored or read.
 */

/** Old app's "I'm taking the wheel": accepted, nothing recorded. */
export function driverTakeWheel(_req: Request, res: Response) {
  res.status(200).json({ status: 'success', data: { switched: false, shifts: [] } })
}

/** Old app's "At the wheel" card: no shifts any more. */
export function getShifts(_req: Request, res: Response) {
  res.status(200).json({ status: 'success', data: [] })
}
