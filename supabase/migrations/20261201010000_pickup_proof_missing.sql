-- Proof missing on a pickup (2026-12-01).
--
-- The drop-off version (20261127010000_proof_missing.sql) left pickups out.
-- When the office loads a run for the driver ("Complete for the driver": phone
-- stolen, dead or lost) no photo is recorded, so nothing shows what was loaded.
-- The run's pickup now counts as "Proof missing" until staff upload a Proof of
-- Pickup for it (the signed loading slip / gate pass / warehouse release that
-- came back on paper). It counts at once, there is no review step. The office
-- is reminded each office morning with the drop-offs (proof-missing.scheduler.ts).
--
-- 1. documents.document_type: 'proof_of_pickup' added.
-- 2. documents.trip_id: which run's pickup a Proof of Pickup proves.
--    Checked pg_constraint 2026-12-01: no FK between documents and
--    booking_trips before this one, so no PostgREST embed becomes ambiguous.
--    ON DELETE SET NULL: the file is evidence and stays.
-- 3. booking_trips.pickup_proof_reminded_at: when the office was last reminded
--    about this run's missing pickup proof (one reminder per booking per morning).

-- 1 ----------------------------------------------------------------------------
alter table public.documents drop constraint if exists documents_document_type_check;
alter table public.documents add constraint documents_document_type_check
  check (document_type in ('contract', 'proof_of_delivery', 'proof_of_pickup', 'vehicle_registration', 'vehicle_insurance', 'other'));

-- 2 ----------------------------------------------------------------------------
alter table public.documents
  add column if not exists trip_id uuid
    references public.booking_trips(trip_id) on delete set null;

create index if not exists idx_documents_trip_id
  on public.documents(trip_id) where trip_id is not null;

alter table public.documents drop constraint if exists chk_documents_trip;
alter table public.documents add constraint chk_documents_trip
  check (trip_id is null or (document_type = 'proof_of_pickup' and booking_id is not null));

-- A Proof of Pickup is always a booking's (never a vehicle's or a client's).
alter table public.documents drop constraint if exists chk_documents_pickup_booking;
alter table public.documents add constraint chk_documents_pickup_booking
  check (document_type <> 'proof_of_pickup' or (booking_id is not null and truck_id is null));

comment on column public.documents.trip_id is
  'The run whose pickup a Proof of Pickup proves. Once uploaded (and not archived) it clears that pickup''s "Proof missing" mark. Set automatically on a booking with one run.';

-- 3 ----------------------------------------------------------------------------
alter table public.booking_trips
  add column if not exists pickup_proof_reminded_at timestamptz;

comment on column public.booking_trips.pickup_proof_reminded_at is
  'Last time the office was reminded that this run''s pickup has no proof (loaded without a photo and no Proof of Pickup). proof-missing.scheduler.ts.';
