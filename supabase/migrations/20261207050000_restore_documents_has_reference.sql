-- Restore chk_documents_has_reference (found 2026-12-07).
--
-- 20261108000000 set it as "booking, delivery, maintenance, client or truck".
-- 20261202010000 dropped documents.maintenance_id, and Postgres silently
-- dropped this CHECK with it (a check that names a dropped column goes too),
-- so since then a document row could belong to nothing. Same rule without the
-- removed column. Checked first: 0 documents on production or TEST break it.

alter table public.documents drop constraint if exists chk_documents_has_reference;
alter table public.documents add constraint chk_documents_has_reference
  check (booking_id is not null or delivery_id is not null
         or client_id is not null or truck_id is not null);
