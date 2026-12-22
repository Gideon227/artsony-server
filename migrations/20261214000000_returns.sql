-- Buyer returns.
--
-- A return is requested by the buyer within the return window after delivery,
-- reviewed by an admin, shipped back to the seller on a Terminal reverse
-- shipment (buyer address -> seller address) and finally refunded once the
-- item has arrived. Terminal has no return endpoint, so the reverse shipment is
-- a normal shipment and its Terminal ids live on this row.

CREATE TABLE IF NOT EXISTS public.order_returns (
  id                      UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_item_physical_id  UUID          NOT NULL REFERENCES public.order_item_physical(id) ON DELETE RESTRICT,
  order_item_id           UUID          NOT NULL REFERENCES public.order_items(id) ON DELETE RESTRICT,
  order_id                UUID          NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  buyer_id                UUID          NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  seller_id               UUID          NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,

  reason_code             TEXT          NOT NULL CHECK (reason_code IN
                            ('DAMAGED', 'NOT_AS_DESCRIBED', 'WRONG_ITEM', 'CHANGED_MIND', 'OTHER')),
  reason_text             TEXT          NOT NULL CHECK (char_length(reason_text) BETWEEN 10 AND 2000),
  status                  TEXT          NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
                            'REQUESTED', 'APPROVED', 'REJECTED', 'BOOKING', 'BOOKING_FAILED',
                            'BOOKED', 'IN_TRANSIT', 'RECEIVED', 'REFUNDED', 'CANCELLED'
                          )),
  delivered_at            TIMESTAMPTZ   NOT NULL,
  reviewed_by             UUID,
  reviewed_at             TIMESTAMPTZ,
  admin_notes             TEXT,

  currency                VARCHAR(10)   NOT NULL DEFAULT 'USD',
  carrier_name            TEXT,
  carrier_slug            TEXT,
  return_shipping_cost    NUMERIC(12,2) CHECK (return_shipping_cost IS NULL OR return_shipping_cost >= 0),
  terminal_shipment_id    TEXT,
  terminal_rate_id        TEXT,
  terminal_refs           JSONB         NOT NULL DEFAULT '{}'::JSONB,
  tracking_number         TEXT,
  tracking_url            TEXT,
  label_url               TEXT,
  attempts                INTEGER       NOT NULL DEFAULT 0,
  last_error              TEXT,
  last_error_code         TEXT,

  buyer_refund_amount     NUMERIC(12,2) CHECK (buyer_refund_amount IS NULL OR buyer_refund_amount >= 0),
  seller_reversal_amount  NUMERIC(12,2) CHECK (seller_reversal_amount IS NULL OR seller_reversal_amount >= 0),
  refunded_at             TIMESTAMPTZ,

  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- One return per item: a rejected or buyer-cancelled request is the only state
-- that frees the item for a new request.
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_returns_open_per_item
  ON public.order_returns (order_item_physical_id)
  WHERE status NOT IN ('CANCELLED');

CREATE INDEX IF NOT EXISTS idx_order_returns_status ON public.order_returns (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_returns_buyer  ON public.order_returns (buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_returns_seller ON public.order_returns (seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_returns_terminal
  ON public.order_returns (terminal_shipment_id)
  WHERE terminal_shipment_id IS NOT NULL;

ALTER TABLE public.order_returns ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.claim_return_booking(p_return_id UUID)
RETURNS SETOF public.order_returns
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.order_returns
  SET    status     = 'BOOKING',
         attempts   = attempts + 1,
         updated_at = NOW()
  WHERE  id = p_return_id
    AND (
      status IN ('APPROVED', 'BOOKING_FAILED')
      OR (status = 'BOOKING' AND updated_at < NOW() - INTERVAL '10 minutes')
    )
  RETURNING *;
$$;
