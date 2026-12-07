-- Log retention (user 2026-12-07: "data retention for all the logs, automatically
-- archive them within 3 months").
--
-- Standard: PCI DSS v4.0 10.5.1 keeps audit history 12 months with the latest
-- 3 months immediately available; AWS CloudTrail shows 90 days and moves the
-- rest to storage; Datadog / Splunk drop routine noise before archiving. The
-- Data Privacy Act (RA 10173) says personal data is kept no longer than needed.
--
-- The rule (chosen by the user):
--   * audit_logs, system_logs: newer than 3 months = the Logs screens;
--     3 to 12 months = the Archive module (read-only); older than 12 months = deleted.
--     The archive is a time window, not a second table: the rows never move,
--     the API reads `timestamp < now - 3 months` for the archive, so nothing
--     can be lost between two tables and the FKs / embeds stay as they are.
--   * system_logs at level info (the scheduler heartbeats, ~96% of the rows):
--     deleted at 3 months, never archived.
--   * login_history (sign-in attempts with device and city; no screen shows
--     it): deleted at 3 months.
--   * system_log_issues closed (resolved / ignored) and quiet for 12 months:
--     deleted (system_logs.issue_id is ON DELETE SET NULL).
--
-- The cut-off times come from the API (lib/log-retention.ts) so the screens and
-- the purge use the same months. One call deletes at most p_batch rows per
-- kind, so no single statement holds locks on a table that is written to all
-- the time; the API calls it again until every count is below p_batch.

CREATE OR REPLACE FUNCTION public.purge_old_logs(
  p_live_cutoff timestamptz,
  p_keep_cutoff timestamptz,
  p_batch       integer DEFAULT 5000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n_audit      integer;
  n_system     integer;
  n_heartbeat  integer;
  n_signin     integer;
  n_issues     integer;
BEGIN
  IF p_keep_cutoff > p_live_cutoff THEN
    RAISE EXCEPTION 'keep cut-off (%) is newer than the live cut-off (%)', p_keep_cutoff, p_live_cutoff;
  END IF;
  -- Never closer than 30 days, whatever the caller sends: a wrong clock or a
  -- bad constant must not wipe recent logs.
  IF p_live_cutoff > now() - interval '30 days' THEN
    RAISE EXCEPTION 'live cut-off % is less than 30 days ago', p_live_cutoff;
  END IF;

  DELETE FROM audit_logs WHERE log_id IN (
    SELECT log_id FROM audit_logs WHERE "timestamp" < p_keep_cutoff LIMIT p_batch);
  GET DIAGNOSTICS n_audit = ROW_COUNT;

  DELETE FROM system_logs WHERE log_id IN (
    SELECT log_id FROM system_logs WHERE "timestamp" < p_keep_cutoff LIMIT p_batch);
  GET DIAGNOSTICS n_system = ROW_COUNT;

  DELETE FROM system_logs WHERE log_id IN (
    SELECT log_id FROM system_logs
     WHERE log_level = 'info' AND "timestamp" < p_live_cutoff LIMIT p_batch);
  GET DIAGNOSTICS n_heartbeat = ROW_COUNT;

  DELETE FROM login_history WHERE id IN (
    SELECT id FROM login_history WHERE created_at < p_live_cutoff LIMIT p_batch);
  GET DIAGNOSTICS n_signin = ROW_COUNT;

  DELETE FROM system_log_issues WHERE issue_id IN (
    SELECT issue_id FROM system_log_issues
     WHERE status <> 'open' AND last_seen < p_keep_cutoff LIMIT p_batch);
  GET DIAGNOSTICS n_issues = ROW_COUNT;

  RETURN jsonb_build_object(
    'audit_logs',        n_audit,
    'system_logs',       n_system,
    'info_system_logs',  n_heartbeat,
    'login_history',     n_signin,
    'system_log_issues', n_issues
  );
END;
$$;

REVOKE ALL ON FUNCTION public.purge_old_logs(timestamptz, timestamptz, integer) FROM PUBLIC, anon, authenticated;
-- Functions made by apply-migration.mjs get no Supabase default grant.
GRANT EXECUTE ON FUNCTION public.purge_old_logs(timestamptz, timestamptz, integer) TO service_role;

-- The live signal on the two log tables no longer fires on DELETE. Only rows
-- past the 3-month window are ever deleted, so no live Logs screen shows them,
-- and a purge of thousands of rows would otherwise send thousands of
-- broadcasts to every open Logs screen.
DROP TRIGGER IF EXISTS live_signal ON public.audit_logs;
CREATE TRIGGER live_signal AFTER INSERT OR UPDATE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.live_signal_trigger('log_id', 'live:audit_logs');

DROP TRIGGER IF EXISTS live_signal ON public.system_logs;
CREATE TRIGGER live_signal AFTER INSERT OR UPDATE ON public.system_logs
  FOR EACH ROW EXECUTE FUNCTION public.live_signal_trigger('log_id', 'live:system_logs');
