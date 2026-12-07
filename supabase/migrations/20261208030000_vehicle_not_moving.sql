-- Not moving / No location (2026-12-08): two office-only marks on a booking
-- that is In Transit, set and cleared by vehicle-idle.scheduler.ts. Like Late
-- start and Delayed, flags on the booking, never a status. The client is never
-- told (user 2026-12-08).
--
-- Not moving: the truck's reported positions stayed within 150 m for 30
-- minutes, away from the pick-up point and every drop-off, while the delivery
-- is not paused and no breakdown is waiting for the office.
--   stopped_since        when the truck stopped (the first fix of the stay).
--                        Null = moving. A new stay gets a new instant.
--   stopped_reminded_at  when the Operations Manager and Company Administrator
--                        were last told; the 30-minute repeats are timed from it.
--   stopped_checked_at   the office called the driver and marked it Checked
--                        (fuel, lunch, coding hours…). Stops the reminders for
--                        this stay only; cleared with stopped_since when the
--                        truck moves. The note goes to the audit log, never
--                        onto the booking, so a client read can't carry it.
--
-- No location: the phone sent positions earlier in this delivery but none for
-- 30 minutes (dead battery, no signal, app closed). The system can't tell
-- whether the truck moves, so it is a separate mark from Not moving.
--   no_location_since / no_location_reminded_at / no_location_checked_at
--                        the same three, for that case. no_location_since is
--                        the time of the last fix received.
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS stopped_since            timestamptz,
  ADD COLUMN IF NOT EXISTS stopped_reminded_at      timestamptz,
  ADD COLUMN IF NOT EXISTS stopped_checked_at       timestamptz,
  ADD COLUMN IF NOT EXISTS no_location_since        timestamptz,
  ADD COLUMN IF NOT EXISTS no_location_reminded_at  timestamptz,
  ADD COLUMN IF NOT EXISTS no_location_checked_at   timestamptz;

-- The scheduler re-reads every flagged booking each tick to clear it.
CREATE INDEX IF NOT EXISTS bookings_stopped_since_idx
  ON public.bookings (stopped_since) WHERE stopped_since IS NOT NULL;
CREATE INDEX IF NOT EXISTS bookings_no_location_since_idx
  ON public.bookings (no_location_since) WHERE no_location_since IS NOT NULL;
