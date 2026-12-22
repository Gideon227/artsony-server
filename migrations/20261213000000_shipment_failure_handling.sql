-- Failure handling for shipments.
--
--   * order_shipments records when the buyer's shipping payment was refunded,
--     so a refund can only ever be issued once per shipment
--   * order_shipment_adjustments is the ledger of carrier-side cost changes that
--     arrive after booking (reconciliation charges, hub issue fees), kept in the
--     currency Terminal reports them in, with a once-only seller charge marker

ALTER TABLE public.order_shipments
  ADD COLUMN IF NOT EXISTS cancelled_at            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS shipping_refunded_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS shipping_refund_amount  NUMERIC(12,2)
    CHECK (shipping_refund_amount IS NULL OR shipping_refund_amount >= 0);

CREATE TABLE IF NOT EXISTS public.order_shipment_adjustments (
  id                          UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
  shipment_id                 UUID          NOT NULL REFERENCES public.order_shipments(id) ON DELETE CASCADE,
  kind                        TEXT          NOT NULL CHECK (kind IN ('RECONCILIATION', 'HUB_ISSUE')),
  event                       TEXT          NOT NULL,
  reference                   TEXT          NOT NULL,
  amount                      NUMERIC(14,2) NOT NULL,
  currency                    VARCHAR(10)   NOT NULL,
  details                     JSONB         NOT NULL DEFAULT '{}'::JSONB,
  charged_to_seller_at        TIMESTAMPTZ,
  charged_to_seller_amount    NUMERIC(12,2) CHECK (charged_to_seller_amount IS NULL OR charged_to_seller_amount > 0),
  created_at                  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT order_shipment_adjustments_reference_unique UNIQUE (shipment_id, reference)
);

CREATE INDEX IF NOT EXISTS idx_order_shipment_adjustments_shipment
  ON public.order_shipment_adjustments (shipment_id, created_at DESC);

ALTER TABLE public.order_shipment_adjustments ENABLE ROW LEVEL SECURITY;
