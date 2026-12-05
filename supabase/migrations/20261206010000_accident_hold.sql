-- An accident the trip can't continue from is handled like a breakdown
-- (user 2026-12-06, fixes 1A + 1D):
--   * the driver's report holds the vehicle (trucks.maintenance_reason = 'accident')
--     and flags the booking for the office's decision, as a breakdown does;
--   * the booking remembers WHICH it was (bookings.breakdown_kind), so the
--     sub-tag, the panel and the reminders say "Accident" rather than "Breakdown";
--   * the office can pause a delivery for an "Accident" (a new pause reason the
--     client is shown, next to "Vehicle breakdown").
-- breakdown_kind is a plain column with no FK (bookings and driver_reports are
-- already linked elsewhere; a second relationship breaks unnamed embeds). It is
-- set and cleared together with breakdown_reported_at. NULL on a flagged
-- booking reads as a breakdown (flags raised before this migration).

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS breakdown_kind varchar(30)
    CHECK (breakdown_kind IS NULL OR breakdown_kind IN ('vehicle_breakdown', 'accident'));

COMMENT ON COLUMN public.bookings.breakdown_kind IS
  'Which driver report flagged the booking for the office: vehicle_breakdown or accident. Cleared with breakdown_reported_at.';

ALTER TABLE public.trucks DROP CONSTRAINT IF EXISTS trucks_maintenance_reason_check;
ALTER TABLE public.trucks ADD CONSTRAINT trucks_maintenance_reason_check
  CHECK (maintenance_reason IS NULL OR maintenance_reason IN ('breakdown', 'accident'));

ALTER TABLE public.booking_pauses DROP CONSTRAINT IF EXISTS booking_pauses_reason_check;
ALTER TABLE public.booking_pauses ADD CONSTRAINT booking_pauses_reason_check
  CHECK (reason IN ('weather', 'vehicle_breakdown', 'accident', 'pickup_closed', 'dropoff_closed', 'road_closed', 'other'));
