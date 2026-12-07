import { z } from 'zod'

/** "Checked": the office reached the driver about a Not moving / No location mark. */
export const checkVehicleIdleSchema = z.object({
  kind: z.enum(['not_moving', 'no_location']),
  note: z.string().trim().min(3, 'Say what the driver told you').max(500),
}).strict()
