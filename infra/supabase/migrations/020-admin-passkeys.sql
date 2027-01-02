-- Admin WebAuthn / Passkey (Fingerprint, Face ID, Windows Hello) credentials.
-- Service-role only; zero biometric data is ever stored (public keys only).

CREATE TABLE IF NOT EXISTS public.admin_passkeys (
  id              TEXT PRIMARY KEY,
  label           TEXT NOT NULL DEFAULT 'Device',
  public_key      TEXT NOT NULL,
  counter         BIGINT NOT NULL DEFAULT 0,
  device_type     TEXT,
  backed_up       BOOLEAN NOT NULL DEFAULT FALSE,
  transports      TEXT[] NOT NULL DEFAULT '{}',
  created_by      TEXT,
  created_at      BIGINT NOT NULL,
  last_used_at    BIGINT
);

CREATE INDEX IF NOT EXISTS idx_admin_passkeys_created_at
  ON public.admin_passkeys (created_at DESC);

ALTER TABLE public.admin_passkeys ENABLE ROW LEVEL SECURITY;
