-- Catalogue entries are unique, ignoring case and outer spaces (2026-12-06).
--
-- The service already refused a repeated handling code, but not a repeated
-- handling-code name, and nothing at all for products; with no database rule
-- behind it, "FR / FRAGILE" was added on 2026-11-04 next to "FRA / FRAGILE".
--
-- 1. Merge each duplicate into the oldest entry with that name (on production:
--    FR into FRA; the test database also has its own). Bookings that used the
--    newer entry now use the oldest. When a cargo item already had the kept
--    handling code in its other slot, the duplicate's slot is cleared instead
--    of holding the same code twice. Revision snapshots keep the text they
--    were taken with ("FR"); only the live link moves.
-- 2. Unique indexes on the normalised values, so two saves at the same moment
--    can't both get through.

DO $$
DECLARE
  r record;
BEGIN
  -- Handling codes with the same name (codes are already unique).
  FOR r IN
    SELECT h.handling_code_id AS drop_id,
           first_value(h.handling_code_id) OVER w AS keep_id,
           row_number() OVER w AS rn
      FROM public.handling_codes h
    WINDOW w AS (PARTITION BY lower(trim(h.name)) ORDER BY h.created_at, h.handling_code_id)
  LOOP
    CONTINUE WHEN r.rn = 1;
    UPDATE public.booking_cargo_items SET ashc_id = NULL WHERE ashc_id = r.drop_id AND shc_id = r.keep_id;
    UPDATE public.booking_cargo_items SET shc_id  = NULL WHERE shc_id  = r.drop_id AND ashc_id = r.keep_id;
    UPDATE public.booking_cargo_items SET shc_id  = r.keep_id WHERE shc_id  = r.drop_id;
    UPDATE public.booking_cargo_items SET ashc_id = r.keep_id WHERE ashc_id = r.drop_id;
    DELETE FROM public.record_locks WHERE resource_type = 'handling_code' AND resource_id::text = r.drop_id::text;
    DELETE FROM public.handling_codes WHERE handling_code_id = r.drop_id;
  END LOOP;

  -- Commodities with the same name.
  FOR r IN
    SELECT c.commodity_id AS drop_id,
           first_value(c.commodity_id) OVER w AS keep_id,
           row_number() OVER w AS rn
      FROM public.commodities c
    WINDOW w AS (PARTITION BY lower(trim(c.name)) ORDER BY c.created_at, c.commodity_id)
  LOOP
    CONTINUE WHEN r.rn = 1;
    UPDATE public.booking_cargo_items SET commodity_id = r.keep_id WHERE commodity_id = r.drop_id;
    UPDATE public.products            SET commodity_id = r.keep_id WHERE commodity_id = r.drop_id;
    DELETE FROM public.record_locks WHERE resource_type = 'commodity' AND resource_id::text = r.drop_id::text;
    DELETE FROM public.commodities WHERE commodity_id = r.drop_id;
  END LOOP;

  -- Products with the same name under the same commodity (after the merge above).
  FOR r IN
    SELECT p.product_id AS drop_id,
           first_value(p.product_id) OVER w AS keep_id,
           row_number() OVER w AS rn
      FROM public.products p
    WINDOW w AS (PARTITION BY p.commodity_id, lower(trim(p.name)) ORDER BY p.created_at, p.product_id)
  LOOP
    CONTINUE WHEN r.rn = 1;
    UPDATE public.booking_cargo_items SET product_id = r.keep_id WHERE product_id = r.drop_id;
    DELETE FROM public.record_locks WHERE resource_type = 'product' AND resource_id::text = r.drop_id::text;
    DELETE FROM public.products WHERE product_id = r.drop_id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS handling_codes_code_unique
  ON public.handling_codes (lower(trim(code)));
CREATE UNIQUE INDEX IF NOT EXISTS handling_codes_name_unique
  ON public.handling_codes (lower(trim(name)));
CREATE UNIQUE INDEX IF NOT EXISTS commodities_name_unique
  ON public.commodities (lower(trim(name)));
-- A product name is unique within its commodity.
CREATE UNIQUE INDEX IF NOT EXISTS products_commodity_name_unique
  ON public.products (commodity_id, lower(trim(name)));
