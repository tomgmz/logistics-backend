-- Lock for investigation (2026-12-02).
--
-- The IT Administrator can put an account on hold while something is looked
-- into: the account is deactivated, signed out everywhere and its Supabase login
-- banned (the same path as Deactivate), and these columns say who did it, when
-- and why. Industry pattern: Google Workspace / Microsoft 365 "suspend" plus
-- evidence preserved, instead of resetting the user's password and signing in
-- as them, which would make nothing done afterwards provable as the user's.
--
-- While investigation_locked_at is set, Activate and Restore are refused; only
-- the IT Administrator's "Lift Investigation Lock" clears it, and it puts the
-- account back to the status it had before the lock (investigation_prior_status).
--
-- Plain uuid for investigation_locked_by, no FK: users is already embedded with
-- itself and other tables by unnamed relationships, and a second users -> users
-- FK would make those embeds ambiguous (see docs/loopholes, check-embeds).

alter table public.users
  add column if not exists investigation_locked_at   timestamptz,
  add column if not exists investigation_locked_by   uuid,
  add column if not exists investigation_reason      text,
  add column if not exists investigation_prior_status text;

alter table public.users
  drop constraint if exists users_investigation_prior_status_check;
alter table public.users
  add constraint users_investigation_prior_status_check
  check (investigation_prior_status is null
         or investigation_prior_status in ('active', 'deactivated', 'permanently_locked', 'inactive'));

-- A lock always carries its reason and who set it.
alter table public.users
  drop constraint if exists users_investigation_lock_complete_check;
alter table public.users
  add constraint users_investigation_lock_complete_check
  check (investigation_locked_at is null
         or (investigation_locked_by is not null and investigation_reason is not null));

comment on column public.users.investigation_locked_at    is 'Set while the IT Administrator has the account locked for investigation; Activate/Restore refused until lifted.';
comment on column public.users.investigation_locked_by    is 'user_id of the IT Administrator who locked it (no FK on purpose).';
comment on column public.users.investigation_reason       is 'Why the account was locked, as typed by the IT Administrator.';
comment on column public.users.investigation_prior_status is 'Status before the lock, restored when it is lifted.';
