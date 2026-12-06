-- The IT Administrator handover RPCs were refused with "permission denied for
-- function start_it_admin_handover".
--
-- 20261025010000_it_admin_handover_two_step.sql revoked EXECUTE from public,
-- anon and authenticated but never granted it to service_role. Functions made
-- by apply-migration.mjs (direct connection as postgres) get no Supabase
-- default grant, so after the revoke only postgres could run them, and the API
-- (service_role through PostgREST) could not start, add a successor to, or
-- complete a handover.
grant execute on function public.start_it_admin_handover(uuid, text, integer) to service_role;
grant execute on function public.add_it_admin_successor(uuid, uuid, text, text, text, text, text, text) to service_role;
grant execute on function public.complete_it_admin_handover(uuid) to service_role;
