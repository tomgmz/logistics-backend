-- Emailed code after an IT Administrator password reset (2026-12-02, user decision).
--
-- A temporary password the IT Administrator handed over is not enough on its
-- own: the next sign-in also needs the 6-digit code emailed to the account's own
-- address. The password travels by phone or in person, the code by email, so
-- someone who only got the temporary password (a caller who tricked the help
-- desk, or the IT Administrator themselves) cannot get in. Industry pattern:
-- Microsoft 365 keeps MFA after an admin password reset; NIST SP 800-63B-4
-- treats recovery as an identity event.
--
-- Set by the IT Administrator's reset (and Lift Lock with reset). Cleared when
-- the emailed code is verified, or when the person resets their own password
-- through an emailed link (which already proves the mailbox).

alter table public.users
  add column if not exists reset_code_required boolean not null default false;

comment on column public.users.reset_code_required is
  'True after an IT Administrator password reset: the next password sign-in also needs the emailed code.';
