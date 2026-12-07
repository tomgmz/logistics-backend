-- A proof photo for every BLOWBAGETS item (user 2026-12-07).
--
-- The Fleet Manager's inspection now carries one stamped photo per vehicle
-- item (battery, lights, oil, water, brakes, air, gas, engine, tires). Self is
-- the driver's, answered at Start Navigation, so it has no photo here.
--
-- Stored as a JSON array of { "item": "<key>", "url": "r2://truck_inspections/<truck_id>/..." }
-- so the API's file-link middleware (fields named url / *_url) signs each one
-- on the way out and turns a sealed link back into its reference on the way in.
--
-- Null on inspections recorded before this change: they read as "no photos".

alter table public.truck_inspections
  add column if not exists photos jsonb;
