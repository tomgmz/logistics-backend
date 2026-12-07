-- Rejection names what is wrong; resubmitting makes a NEW booking (2026-12-07).
--
-- 1. rejection_fields: the parts of the booking the General Manager or Company
--    Administrator marked as wrong when rejecting it (lib/rejection-fields.ts).
--    The client's resubmission may change only these; the server copies every
--    other part from the rejected booking. NULL = a rejection from before this
--    change (or an operational cancel): everything may change.
--
-- 2. A rejected booking stays cancelled for good. Edit & Resubmit creates a new
--    booking (new id, new reference number) copied from it:
--      new.resubmitted_from = the rejected booking (FK, unique: one rejected
--                             booking is resubmitted at most once, which also
--                             stops two submissions racing each other)
--      old.resubmitted_as   = the new booking (plain uuid, no second FK
--                             between bookings and bookings, see CLAUDE.md)
--    resubmission_count on the new booking is the old one's + 1, so the
--    three-resubmission limit counts the whole chain.
--    Industry: a closed order is never reopened; a new one is made "with
--    reference" (SAP), "Rebook" (Lalamove / Grab).

alter table public.bookings
  add column if not exists rejection_fields text[],
  add column if not exists resubmitted_from uuid,
  add column if not exists resubmitted_as   uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_rejection_fields_check') then
    alter table public.bookings add constraint bookings_rejection_fields_check
      check (rejection_fields is null or rejection_fields <@ array[
        'pickup_date', 'pickup_time', 'pickup_location', 'dropoffs', 'cargo', 'documents'
      ]::text[]);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'bookings_resubmitted_from_fkey') then
    alter table public.bookings add constraint bookings_resubmitted_from_fkey
      foreign key (resubmitted_from) references public.bookings(booking_id) on delete set null;
  end if;
end $$;

create unique index if not exists bookings_resubmitted_from_key
  on public.bookings (resubmitted_from) where resubmitted_from is not null;

comment on column public.bookings.rejection_fields is
  'Parts marked wrong at rejection (pickup_date, pickup_time, pickup_location, dropoffs, cargo, documents); only these may change in the resubmission. NULL = all.';
comment on column public.bookings.resubmitted_from is
  'The rejected booking this one was resubmitted from (the client''s correction is a new booking).';
comment on column public.bookings.resubmitted_as is
  'The new booking this rejected one was resubmitted as. Set once; the rejected booking stays cancelled.';

-- booking_snapshot() also carries the parts marked wrong, so "Changes after
-- Rejection" can show what the client was asked to fix.
create or replace function public.booking_snapshot(p_booking_id uuid)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'origin',                 b.origin,
    'schedule_date',          b.schedule_date,
    'call_time',              b.call_time,
    'truck_type_needed',      b.truck_type_needed,
    'required_volume_cbm',    b.required_volume_cbm,
    'required_weight_kg',     b.required_weight_kg,
    'required_length_cm',     b.required_length_cm,
    'required_net_weight_kg', b.required_net_weight_kg,
    'stackable_required',     b.stackable_required,
    'non_stackable_cargo',    b.non_stackable_cargo,
    'transaction_documents',  coalesce(to_jsonb(b.transaction_documents), '[]'::jsonb),
    -- The decision this version received (set on the "before" side only).
    'gm_status',              b.gm_status,
    'rejection_reason',       b.rejection_reason,
    'rejection_fields',       to_jsonb(b.rejection_fields),
    'rejected_role',          case when b.gm_status = 'rejected' then b.gm_reviewed_role else cu.role end,
    'rejected_at',            case when b.gm_status = 'rejected' then b.gm_reviewed_at else b.cancelled_at end,
    'destinations', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sequence_order', d.sequence_order,
               'address',        d.address,
               'notes',          d.notes
             ) order by d.sequence_order), '[]'::jsonb)
        from public.booking_destinations d
       where d.booking_id = b.booking_id
    ),
    'cargo_items', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'dropoff_sequence_order', d.sequence_order,
               'commodity',  coalesce(cm.name, c.commodity_text),
               'product',    coalesce(p.name,  c.product_text),
               'unit',       p.unit,
               'shc',        coalesce(shc.code, c.shc_text),
               'ashc',       coalesce(ashc.code, c.ashc_text),
               'quantity',   c.quantity,
               'weight_kg',  c.weight_kg,
               'volume_cbm', c.volume_cbm,
               'length_cm',  c.length_cm,
               'width_cm',   c.width_cm,
               'height_cm',  c.height_cm,
               'dimension_unit', c.dimension_unit,
               'notes',      c.notes
             ) order by d.sequence_order nulls last, c.created_at, c.item_id), '[]'::jsonb)
        from public.booking_cargo_items c
        left join public.booking_destinations d    on d.destination_id      = c.destination_id
        left join public.commodities          cm   on cm.commodity_id       = c.commodity_id
        left join public.products             p    on p.product_id          = c.product_id
        left join public.handling_codes       shc  on shc.handling_code_id  = c.shc_id
        left join public.handling_codes       ashc on ashc.handling_code_id = c.ashc_id
       where c.booking_id = b.booking_id
    )
  )
  from public.bookings b
  left join public.users cu on cu.user_id = b.cancelled_by
  where b.booking_id = p_booking_id
$$;

revoke all on function public.booking_snapshot(uuid) from public, anon, authenticated;
