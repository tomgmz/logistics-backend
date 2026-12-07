-- The client cancels their own booking before it is approved (2026-12-07).
--
-- The booking keeps status 'cancelled' (every "finished / inactive" check in
-- the system already treats it that way), but it is told apart from an 8338
-- rejection by client_cancelled_at: screens label it "Cancelled", not
-- "Rejected", and it never offers Edit & Resubmit.
-- Industry: Lalamove, Grab, Onfleet and Shipday let the customer cancel free
-- until a driver is assigned, keep the record, and ask an optional reason
-- from a short list.
--
--   client_cancelled_at   when the client cancelled it (NULL = not a client cancel)
--   client_cancel_reason  optional code from lib/client-cancel-reasons.ts
--   client_cancel_note    optional free text (mainly for "other"), up to 500 characters

alter table public.bookings
  add column if not exists client_cancelled_at  timestamptz,
  add column if not exists client_cancel_reason text,
  add column if not exists client_cancel_note   text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_client_cancel_reason_check') then
    alter table public.bookings add constraint bookings_client_cancel_reason_check
      check (client_cancel_reason is null or client_cancel_reason in (
        'plans_changed', 'booked_by_mistake', 'wrong_details', 'found_another_way', 'other'
      ));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'bookings_client_cancel_note_check') then
    alter table public.bookings add constraint bookings_client_cancel_note_check
      check (client_cancel_note is null or char_length(client_cancel_note) <= 500);
  end if;
end $$;

comment on column public.bookings.client_cancelled_at is
  'When the client cancelled the booking themselves before approval. Status is cancelled; screens say "Cancelled", not "Rejected".';
comment on column public.bookings.client_cancel_reason is
  'Optional reason code the client picked when cancelling (plans_changed, booked_by_mistake, wrong_details, found_another_way, other).';
comment on column public.bookings.client_cancel_note is
  'Optional note the client typed when cancelling.';
