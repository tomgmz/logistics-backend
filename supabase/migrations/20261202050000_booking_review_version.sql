-- Version of what an approver decides on (2026-12-02).
--
-- The client can change a booking while it waits for the General Manager, and
-- the General Manager or the Company Administrator decides on it. The screen
-- lock keeps them apart while the booking is open, but a lock lapses (laptop
-- asleep, signal lost, idle tab), and then an approval could land on details
-- the approver never saw. Industry pattern: optimistic concurrency (ETag /
-- If-Match, a version field answered with 409 on mismatch).
--
-- review_version goes up when the client changes the booking (edit while
-- pending, resubmit after a rejection, the older field update) and when it is
-- decided (approved, rejected, cancelled). The decision sends the version its
-- screen showed and is applied only if the booking is still on it.
--
-- Bumped explicitly by those writes, not by a trigger: scheduler stamps, call
-- times and assignment writes must not refuse an approval that is still valid.

alter table public.bookings
  add column if not exists review_version integer not null default 1;

comment on column public.bookings.review_version is
  'Goes up when the client changes the booking or it is decided; a decision is applied only on the version the approver saw.';
