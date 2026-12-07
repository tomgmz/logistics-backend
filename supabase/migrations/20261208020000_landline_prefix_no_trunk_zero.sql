-- Landline area codes are stored as the NTC lists them since 2019: 2 for
-- Metro Manila, two digits elsewhere. The leading 0 is the trunk prefix dialled
-- before the code, not part of it. Rows were saved both ways ("02", "43",
-- "049"), so "032" and "32" could be added as two different codes. This strips
-- the zeros and stops them coming back.
--
-- Checked before writing (2026-12-08): no two rows collide once stripped, on
-- production or the test database. If one ever did, the UPDATE fails on the
-- existing unique key and the whole migration rolls back.

-- The base schema (not in this repo) has a trigger that pads a one-digit
-- prefix back to "0X" on every insert and update, which is how Metro Manila
-- became "02" while Batangas stayed "43". It contradicts the rule above, so it
-- goes first; the API strips the 0 itself (landline-prefix.schema.ts).
DROP TRIGGER IF EXISTS trg_normalize_landline_prefix ON public.landline_prefixes;
DROP FUNCTION IF EXISTS public.normalize_landline_prefix();

UPDATE public.landline_prefixes
   SET prefix = ltrim(prefix, '0')
 WHERE prefix LIKE '0%';

ALTER TABLE public.landline_prefixes
  DROP CONSTRAINT IF EXISTS chk_landline_prefix_format;
ALTER TABLE public.landline_prefixes
  ADD CONSTRAINT chk_landline_prefix_format CHECK (prefix ~ '^[1-9][0-9]?$');
