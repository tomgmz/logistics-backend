-- Rate-limit counters shared by every API server (2026-12-04).
--
-- The help assistant's limits (60 AI questions an hour per client, 20 an hour
-- per landing-page visitor, 200 a day for all visitors together) were counted
-- in each server's memory, so a redeploy reset them and a second server kept
-- its own count. Stripe, GitHub and Cloudflare keep such counters in one shared
-- store; ours is this table (no Redis in the stack).
--
-- One row per counter: a fixed window that starts on the first hit and ends at
-- reset_at. The backend adds a hit with one INSERT … ON CONFLICT, which is
-- atomic, so two servers counting at once never lose a hit. The key is a
-- SHA-256 hash: it is built from an account id, a visitor id or an IP address,
-- and IP addresses are never stored. Rows past reset_at are deleted by the
-- backend itself (lib/shared-rate-limit.ts).

CREATE TABLE IF NOT EXISTS public.rate_limit_counters (
  key       text        PRIMARY KEY,
  hits      integer     NOT NULL DEFAULT 0,
  reset_at  timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS rate_limit_counters_reset_at_idx ON public.rate_limit_counters (reset_at);

ALTER TABLE public.rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limit_counters FROM anon, authenticated;

COMMENT ON TABLE public.rate_limit_counters IS
  'Shared rate-limit windows (help assistant). key = sha256 of the limiter name + who; never an IP in clear.';
