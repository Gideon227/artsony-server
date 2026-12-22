-- Terminal packaging records created for artwork parcels, keyed by box size
-- bucket. Terminal ids differ between its sandbox and live environments, so
-- the environment is part of the key.

CREATE TABLE IF NOT EXISTS public.shipping_packaging (
  id                    UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
  bucket_key            TEXT          NOT NULL,
  environment           TEXT          NOT NULL CHECK (environment IN ('sandbox', 'live')),
  length_cm             NUMERIC(6,1)  NOT NULL CHECK (length_cm > 0),
  width_cm              NUMERIC(6,1)  NOT NULL CHECK (width_cm > 0),
  height_cm             NUMERIC(6,1)  NOT NULL CHECK (height_cm > 0),
  weight_kg             NUMERIC(5,2)  NOT NULL CHECK (weight_kg > 0),
  terminal_id           TEXT          NOT NULL,
  terminal_packaging_id TEXT          NOT NULL,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT shipping_packaging_bucket_env_unique UNIQUE (bucket_key, environment)
);

ALTER TABLE public.shipping_packaging ENABLE ROW LEVEL SECURITY;
