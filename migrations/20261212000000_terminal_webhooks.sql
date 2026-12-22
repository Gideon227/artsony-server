-- Terminal webhook intake.
--
--   * terminal_webhook_events is a durable inbox: an event is stored (and
--     deduplicated) before we acknowledge it, then processed asynchronously
--   * order_item_physical.tracking_url lets buyers open live carrier tracking
--   * order_shipments gains the delivery timestamp and Terminal's proof of
--     delivery link, kept for admins and dispute handling

CREATE TABLE IF NOT EXISTS public.terminal_webhook_events (
  id            UUID         PRIMARY KEY DEFAULT uuid_generate_v4(),
  dedupe_key    TEXT         NOT NULL UNIQUE,
  event         TEXT         NOT NULL,
  shipment_ref  TEXT,
  payload       JSONB        NOT NULL,
  status        TEXT         NOT NULL DEFAULT 'RECEIVED'
                  CHECK (status IN ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED')),
  outcome       TEXT,
  attempts      INTEGER      NOT NULL DEFAULT 0,
  error         TEXT,
  received_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  processed_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_terminal_webhook_events_status
  ON public.terminal_webhook_events (status, received_at);

CREATE INDEX IF NOT EXISTS idx_terminal_webhook_events_shipment
  ON public.terminal_webhook_events (shipment_ref, received_at DESC)
  WHERE shipment_ref IS NOT NULL;

ALTER TABLE public.terminal_webhook_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.order_shipments
  ADD COLUMN IF NOT EXISTS delivered_at           TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proof_of_delivery_url  TEXT;

ALTER TABLE public.order_item_physical
  ADD COLUMN IF NOT EXISTS tracking_url TEXT;
