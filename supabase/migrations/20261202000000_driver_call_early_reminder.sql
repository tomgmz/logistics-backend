-- Driver call time: a second, earlier reminder (user 2026-12-02: "3 hours before
-- and 1 hr before").
--
-- driver_call_early_reminder_for holds the call INSTANT the 3-hours-ahead
-- reminder went out for, the same way driver_call_reminder_for does for the
-- 1-hour one. Moving the call time stops it matching, so the new time gets its
-- own pair of reminders. Plain timestamptz, no FK.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS driver_call_early_reminder_for timestamptz;
