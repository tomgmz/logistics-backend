-- Why a password reset request was closed (2026-12-01).
--
-- status 'cancelled' meant two different things: the IT Administrator pressed
-- Reject, or the system closed the request by itself (the person asked again,
-- signed in, changed their password, or the link sat expired for 7 days). The
-- queue labelled every one of them "Rejected", so self-service links replaced
-- by a newer one read as rejected when nobody had touched them. The reason
-- lived only in System Logs.
--
-- close_reason is stored on the row from now on; the queue shows red
-- "Rejected" only for an IT Administrator's rejection and grey "Closed" with
-- the reason for the rest. Plain text column with a check, no FK, so no
-- PostgREST embed is affected.
--
--   rejected          IT Administrator rejected a waiting request
--   dismissed         IT Administrator removed a request whose link expired
--   replaced          a newer request from the same person took its place
--   signed_in         the person signed in, so the request was no longer needed
--   password_changed  the password was changed another way
--   stale             link expired 7+ days ago and nobody acted on it
--   send_failed       the link email could not be sent

alter table public.password_reset_requests
  add column if not exists close_reason text;

alter table public.password_reset_requests
  drop constraint if exists password_reset_requests_close_reason_check;
alter table public.password_reset_requests
  add constraint password_reset_requests_close_reason_check
  check (close_reason is null or close_reason in (
    'rejected', 'dismissed', 'replaced', 'signed_in', 'password_changed', 'stale', 'send_failed'
  ));

-- Backfill 1: automatic closes, from the System Logs row each one wrote.
update public.password_reset_requests r
   set close_reason = l.reason
  from (
    select distinct on (metadata->>'request_id')
           metadata->>'request_id' as request_id,
           metadata->>'reason'     as reason
      from public.system_logs
     where source = 'password-reset'
       and metadata->>'reason' in ('signed_in', 'password_changed', 'replaced', 'stale')
       and metadata ? 'request_id'
     order by metadata->>'request_id', timestamp desc
  ) l
 where r.status = 'cancelled'
   and r.close_reason is null
   and r.request_id::text = l.request_id;

-- Backfill 2: the IT Administrator's Reject / dismiss, from the audit row
-- ("Reset request <id> for <email> cancelled"). A request whose link had gone
-- out was dismissed; one that never got a link was rejected.
update public.password_reset_requests r
   set close_reason = case when r.sent_at is null then 'rejected' else 'dismissed' end
 where r.status = 'cancelled'
   and r.close_reason is null
   and exists (
     select 1 from public.audit_logs a
      where a.action = 'password_reset_cancelled'
        and a.description like 'Reset request ' || r.request_id::text || ' %'
   );

-- Backfill 3: a self-service link (sent by the person themselves) can never be
-- rejected by anyone, and before this change the only silent close of one
-- without a System Logs row was a newer self-service request replacing it.
update public.password_reset_requests r
   set close_reason = 'replaced'
 where r.status = 'cancelled'
   and r.close_reason is null
   and r.sent_by is not null
   and r.sent_by = r.user_id;

-- Anything left (older rows with no trace) stays null and shows as "Closed".
