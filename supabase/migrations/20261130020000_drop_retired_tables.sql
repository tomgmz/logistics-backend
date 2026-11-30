-- Drop four retired tables (decided 2026-11-30).
--
--   booking_driving_shifts, booking_crew_swaps: driving shifts and the office's
--     main/second driver swap were retired 2026-11-21 (equal crew + one
--     navigating phone). The code that wrote them is removed in the same change;
--     the app's old /driving endpoints now answer without a table.
--   chat_calls: chat calls were removed; only SOS calls remain (emergency_calls).
--   app_releases: the driver app download page was removed.
--
-- Nothing else references them: no foreign keys point in, no views, triggers,
-- policies or realtime publication. Their rows were saved to
-- t:\CP\backups\2026-11-30-dropped-tables.json before this ran.
--
-- The reserved tables (chatbot_tickets, ticket_messages, gps_tracking,
-- maintenance_records, maintenance_requests, vehicle_coding_schedules,
-- ph_holidays) are kept on purpose for planned features.

drop table if exists public.booking_crew_swaps;
drop table if exists public.booking_driving_shifts;
drop table if exists public.chat_calls;
drop table if exists public.app_releases;
