-- Any driver report the trip can't continue from waits for the office's
-- decision, not only a breakdown or an accident (user 2026-12-06, fix 2B):
-- a health emergency or a security threat where the driver answered "No" also
-- flags the booking ("Health Emergency · needs decision"). It doesn't hold the
-- vehicle; only breakdowns and accidents do. bookings.breakdown_kind therefore
-- takes every incident type.

ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_breakdown_kind_check;
ALTER TABLE public.bookings ADD CONSTRAINT bookings_breakdown_kind_check
  CHECK (breakdown_kind IS NULL OR breakdown_kind IN ('vehicle_breakdown', 'accident', 'health_emergency', 'security_threat'));

COMMENT ON COLUMN public.bookings.breakdown_kind IS
  'Which driver report flagged the booking for the office (its incident type). Cleared with breakdown_reported_at.';
