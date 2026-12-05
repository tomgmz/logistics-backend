-- Client data export when sign-in closes (2026-12-05).
--
-- A client's contract ends → 7 days read-only → sign-in closes (lib/contract-status).
-- On that day the backend builds a zip of everything the client could see in
-- the app (spreadsheets + their delivery documents and photos) and emails the
-- client a download link that works without signing in, for 30 days.
-- Industry practice: Google Takeout emails a link to a prepared archive (not an
-- attachment); Salesforce gives a 30-day window after termination, as CSV.
--
-- One row per client per contract end date: a renewal followed by a later end
-- gets its own export. The link's secret is never stored, only its SHA-256.
-- The zip itself lives in R2 (data_exports/...) and is deleted when the link
-- expires (services/admin/client-data-export.service.ts).

CREATE TABLE IF NOT EXISTS public.client_data_exports (
  export_id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id             uuid        NOT NULL REFERENCES public.clients(client_id) ON DELETE CASCADE,
  contract_valid_until  date        NOT NULL,
  status                text        NOT NULL DEFAULT 'building'
                        CHECK (status IN ('building', 'ready', 'sent', 'failed', 'expired')),
  file_ref              text,
  bytes                 bigint,
  file_count            integer,
  token_hash            text        UNIQUE,
  expires_at            timestamptz,
  emailed_to            text,
  sent_at               timestamptz,
  attempts              integer     NOT NULL DEFAULT 0,
  last_error            text,
  download_count        integer     NOT NULL DEFAULT 0,
  last_downloaded_at    timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, contract_valid_until)
);

CREATE INDEX IF NOT EXISTS client_data_exports_expires_idx
  ON public.client_data_exports (expires_at) WHERE status IN ('ready', 'sent');

ALTER TABLE public.client_data_exports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_data_exports FROM anon, authenticated;

COMMENT ON TABLE public.client_data_exports IS
  'Zip of a client''s data, emailed as a 30-day link when sign-in closes after the contract ends. token_hash = sha256 of the link secret.';
