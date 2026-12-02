-- Why a password change is being forced (2026-12-02).
--
-- The forced-change screen used to greet everyone as a new account ("Welcome",
-- "One Time Change Password"), also after the IT Administrator reset someone's
-- password. This says which it is, so the screen can say why:
--   null      a new account's first sign-in (or no reason recorded)
--   it_reset  the IT Administrator reset the password
-- Set together with must_change_password; cleared when the change is done
-- (or the password is reset through an emailed link). Plain text with a check,
-- no FK.

alter table public.users
  add column if not exists must_change_reason text;

alter table public.users
  drop constraint if exists users_must_change_reason_check;
alter table public.users
  add constraint users_must_change_reason_check
  check (must_change_reason is null or must_change_reason in ('it_reset'));

comment on column public.users.must_change_reason is
  'Why must_change_password is on: null = new account, it_reset = IT Administrator reset.';
