-- A breakdown/accident report can't be resolved while its vehicle isn't cleared
-- (user 2026-12-06, fixes 3A + 3B + 3F).
--
-- Company vehicles are checked against trucks.status (no new column). A vendor's
-- vehicle has no fleet record, so the report remembers which vendor vehicle it
-- was about, and the office records the vendor's word that it is fixed:
--   vendor_vehicle_plate      the vendor plate on the booking when the report
--                             was filed (a replacement changes the booking's
--                             plate, not this one)
--   vendor_fix_confirmed_*    "Vendor confirmed the vehicle is fixed": when, who,
--                             and the note (what the vendor said or sent)
-- vendor_fix_confirmed_by is a plain uuid with no FK: driver_reports already has
-- two FKs to users (acknowledged_by, resolved_by), and a third makes unnamed
-- embeds ambiguous.

ALTER TABLE public.driver_reports
  ADD COLUMN IF NOT EXISTS vendor_vehicle_plate    varchar(30),
  ADD COLUMN IF NOT EXISTS vendor_fix_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS vendor_fix_confirmed_by uuid,
  ADD COLUMN IF NOT EXISTS vendor_fix_note         text;

COMMENT ON COLUMN public.driver_reports.vendor_vehicle_plate IS
  'The vendor-supplied vehicle the report was about (no fleet record). Set when filed.';
COMMENT ON COLUMN public.driver_reports.vendor_fix_confirmed_at IS
  'The office recorded the vendor''s confirmation that the vehicle is fixed; unlocks Resolve.';

-- Open reports filed before this column: take the vendor plate from the
-- booking's latest delivery (a replacement since then is the accepted gap).
WITH latest AS (
  SELECT DISTINCT ON (dd.booking_id) dd.booking_id, dd.vendor_vehicle_plate, dd.is_vendor_supplied
    FROM public.deliveries dd
   ORDER BY dd.booking_id, dd.created_at DESC
)
UPDATE public.driver_reports r
   SET vendor_vehicle_plate = upper(trim(l.vendor_vehicle_plate))
  FROM latest l
 WHERE l.booking_id = r.booking_id
   AND r.truck_id IS NULL
   AND r.status <> 'resolved'
   AND r.vendor_vehicle_plate IS NULL
   AND l.is_vendor_supplied
   AND NULLIF(trim(l.vendor_vehicle_plate), '') IS NOT NULL;
