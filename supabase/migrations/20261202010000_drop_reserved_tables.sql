-- Drop the seven reserved tables (user decision 2026-12-02).
--
-- They were kept from 2026-09-29 for planned features that never came. On
-- 2026-12-02 production showed every one of them empty, with no view, trigger,
-- function or realtime publication using them. The app's only use was
-- booking.model remove() detaching maintenance_requests.delivery_id before a
-- delivery is deleted; that code is removed in the same change.
--
-- ORDER: apply this only AFTER the backend without that code is deployed. The
-- old backend still updates maintenance_requests when a booking with a
-- delivery is deleted, and would fail once the table is gone.
--
--   chatbot_tickets, ticket_messages  old support tickets (now support_tickets)
--   gps_tracking                      old tracking (now driver_locations /
--                                     driver_location_history)
--   maintenance_records,
--   maintenance_requests              never-built maintenance module
--   vehicle_coding_schedules          number coding stays a flag on the booking
--   ph_holidays                       left over from billing; office hours
--                                     ignore holidays
--
-- documents.maintenance_id only pointed at maintenance_records and was never
-- set, so it goes too.

do $$
declare
  t text;
  n bigint;
begin
  foreach t in array array['chatbot_tickets', 'ticket_messages', 'gps_tracking',
                           'maintenance_records', 'maintenance_requests',
                           'vehicle_coding_schedules', 'ph_holidays'] loop
    if to_regclass('public.' || t) is not null then
      execute format('select count(*) from public.%I', t) into n;
      if n > 0 then
        raise exception 'refusing to drop %: it has % rows', t, n;
      end if;
    end if;
  end loop;

  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'documents' and column_name = 'maintenance_id') then
    execute 'select count(maintenance_id) from public.documents' into n;
    if n > 0 then
      raise exception 'refusing to drop documents.maintenance_id: % rows use it', n;
    end if;
  end if;
end $$;

alter table public.documents drop column if exists maintenance_id;

drop table if exists public.ticket_messages;
drop table if exists public.chatbot_tickets;
drop table if exists public.gps_tracking;
drop table if exists public.maintenance_requests;
drop table if exists public.maintenance_records;
drop table if exists public.vehicle_coding_schedules;
drop table if exists public.ph_holidays;
