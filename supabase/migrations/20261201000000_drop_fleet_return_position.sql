-- The parking location is removed (user 2026-12-01).
--
-- "Back at the parking" used to save the phone's position, and the Trip Planner
-- measured the drive from that point to the pick-up while ops set the driver
-- call time. Both are gone: the return keeps only its time (fleet_return_at),
-- which still frees the driver(s) and the vehicle.
--
-- Apply AFTER the backend that stops writing these columns is deployed, or the
-- live server's "Back at the parking" fails with "column does not exist".

ALTER TABLE public.bookings
  DROP COLUMN IF EXISTS fleet_return_latitude,
  DROP COLUMN IF EXISTS fleet_return_longitude;
