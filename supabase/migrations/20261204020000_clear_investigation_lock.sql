-- Lock for Investigation removed (2026-12-04, user decision).
--
-- Only the IT Administrator can activate or deactivate an account, so the
-- separate lock (whose point was that nobody else could reopen the account)
-- added nothing: Deactivate now takes a reason for the audit record, and
-- Activate can set a new password first ("activate-with-reset").
--
-- Any account still locked stays deactivated; this only clears the lock fields
-- so Activate is no longer refused. The reason was already in the audit log
-- (account_locked_for_investigation). The columns from 20261202020000 are kept,
-- unused, rather than dropped in the same release as the code that stops
-- reading them.

update public.users
   set investigation_locked_at    = null,
       investigation_locked_by    = null,
       investigation_reason       = null,
       investigation_prior_status = null
 where investigation_locked_at is not null;
