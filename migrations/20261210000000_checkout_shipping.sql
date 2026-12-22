-- Buyer-paid shipping at checkout.
--
--   * orders.shipping_total: what the buyer paid for shipping (subtotal stays
--     the items-only total, so seller proceeds and the 14% fee are unchanged)
--   * order_shipments: one row per (order, seller), snapshotting the quoted
--     rate the buyer chose plus the columns later booking and tracking fill in
--   * order_item_physical.shipment_id: links each physical item to its shipment
--   * create_order_with_items: accepts the shipping total and shipment
--     snapshots, and refuses to commit when the transaction amount does not
--     equal items + shipping or the shipments do not add up to the total

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS shipping_total NUMERIC(12,2) NOT NULL DEFAULT 0
    CHECK (shipping_total >= 0);

CREATE TABLE IF NOT EXISTS public.order_shipments (
  id                    UUID          PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id              UUID          NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  seller_id             UUID          NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  quote_id              UUID          NOT NULL,
  tier                  TEXT          NOT NULL CHECK (tier IN ('STANDARD', 'EXPRESS', 'PRIORITY')),
  carrier_name          TEXT          NOT NULL,
  carrier_slug          TEXT          NOT NULL,
  currency              VARCHAR(10)   NOT NULL,
  rate_amount           NUMERIC(12,2) NOT NULL CHECK (rate_amount >= 0),
  insurance_fee         NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (insurance_fee >= 0),
  shipping_total        NUMERIC(12,2) NOT NULL CHECK (shipping_total >= 0),
  delivery_eta_days     INTEGER       NOT NULL CHECK (delivery_eta_days > 0),
  declared_value        NUMERIC(12,2) NOT NULL CHECK (declared_value >= 0),
  insured               BOOLEAN       NOT NULL,
  parcel                JSONB         NOT NULL,
  origin                JSONB         NOT NULL,
  destination           JSONB         NOT NULL,
  status                TEXT          NOT NULL DEFAULT 'PENDING_BOOKING' CHECK (status IN (
                          'PENDING_BOOKING', 'BOOKING', 'BOOKED', 'NEEDS_ADDRESS_FIX',
                          'AWAITING_FUNDING', 'FAILED', 'CANCELLED'
                        )),
  terminal_shipment_id  TEXT,
  terminal_rate_id      TEXT,
  tracking_number       TEXT,
  tracking_url          TEXT,
  label_url             TEXT,
  booked_amount         NUMERIC(12,2) CHECK (booked_amount >= 0),
  booked_at             TIMESTAMPTZ,
  attempts              INTEGER       NOT NULL DEFAULT 0,
  last_error            TEXT,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT order_shipments_order_seller_unique UNIQUE (order_id, seller_id)
);

CREATE INDEX IF NOT EXISTS idx_order_shipments_terminal_shipment
  ON public.order_shipments (terminal_shipment_id)
  WHERE terminal_shipment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_shipments_status
  ON public.order_shipments (status, created_at);

ALTER TABLE public.order_shipments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.order_item_physical
  ADD COLUMN IF NOT EXISTS shipment_id UUID REFERENCES public.order_shipments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_order_item_physical_shipment
  ON public.order_item_physical (shipment_id)
  WHERE shipment_id IS NOT NULL;

DROP FUNCTION IF EXISTS public.create_order_with_items(
  UUID, NUMERIC, VARCHAR, JSONB, UUID, TEXT, JSONB, NUMERIC, VARCHAR, wallet_network, TEXT, TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_buyer_id         UUID,
  p_subtotal         NUMERIC,
  p_currency         VARCHAR,
  p_shipping_address JSONB,
  p_idempotency_key  UUID,
  p_notes            TEXT,
  p_items            JSONB,
  p_tx_amount        NUMERIC,
  p_tx_currency      VARCHAR,
  p_tx_network       wallet_network,
  p_tx_recipient     TEXT,
  p_tx_expires_at    TIMESTAMPTZ,
  p_shipping_total   NUMERIC DEFAULT 0,
  p_shipments        JSONB   DEFAULT '[]'::JSONB
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_order           public.orders%ROWTYPE;
  v_transaction     public.transactions%ROWTYPE;
  v_item            JSONB;
  v_shipment        JSONB;
  v_inserted        public.order_items%ROWTYPE;
  v_inserted_ship   public.order_shipments%ROWTYPE;
  v_items           JSONB := '[]'::JSONB;
  v_shipments       JSONB := '[]'::JSONB;
  v_shipments_total NUMERIC := 0;
BEGIN
  IF ROUND(p_tx_amount, 2) <> ROUND(p_subtotal + p_shipping_total, 2) THEN
    RAISE EXCEPTION 'Transaction amount does not match order total' USING ERRCODE = '22023';
  END IF;

  FOR v_shipment IN SELECT * FROM jsonb_array_elements(p_shipments)
  LOOP
    v_shipments_total := v_shipments_total + (v_shipment->>'shipping_total')::NUMERIC;
  END LOOP;

  IF ROUND(v_shipments_total, 2) <> ROUND(p_shipping_total, 2) THEN
    RAISE EXCEPTION 'Shipment totals do not match shipping total' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.orders (
    buyer_id, subtotal, shipping_total, currency, shipping_address,
    idempotency_key, notes, status
  ) VALUES (
    p_buyer_id, p_subtotal, p_shipping_total, p_currency, p_shipping_address,
    p_idempotency_key, p_notes, 'PENDING_PAYMENT'
  )
  RETURNING * INTO v_order;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.order_items (
      order_id, artwork_id, seller_id, artwork_title, artwork_slug,
      artwork_thumbnail_url, artwork_format, unit_price, currency,
      quantity, variant_snapshot
    ) VALUES (
      v_order.id,
      (v_item->>'artwork_id')::UUID,
      (v_item->>'seller_id')::UUID,
      v_item->>'artwork_title',
      v_item->>'artwork_slug',
      v_item->>'artwork_thumbnail_url',
      v_item->>'artwork_format',
      (v_item->>'unit_price')::NUMERIC,
      v_item->>'currency',
      (v_item->>'quantity')::INTEGER,
      v_item->'variant_snapshot'
    )
    RETURNING * INTO v_inserted;

    v_items := v_items || jsonb_build_array(to_jsonb(v_inserted.*));
  END LOOP;

  FOR v_shipment IN SELECT * FROM jsonb_array_elements(p_shipments)
  LOOP
    INSERT INTO public.order_shipments (
      order_id, seller_id, quote_id, tier, carrier_name, carrier_slug, currency,
      rate_amount, insurance_fee, shipping_total, delivery_eta_days,
      declared_value, insured, parcel, origin, destination
    ) VALUES (
      v_order.id,
      (v_shipment->>'seller_id')::UUID,
      (v_shipment->>'quote_id')::UUID,
      v_shipment->>'tier',
      v_shipment->>'carrier_name',
      v_shipment->>'carrier_slug',
      v_shipment->>'currency',
      (v_shipment->>'rate_amount')::NUMERIC,
      (v_shipment->>'insurance_fee')::NUMERIC,
      (v_shipment->>'shipping_total')::NUMERIC,
      (v_shipment->>'delivery_eta_days')::INTEGER,
      (v_shipment->>'declared_value')::NUMERIC,
      (v_shipment->>'insured')::BOOLEAN,
      v_shipment->'parcel',
      v_shipment->'origin',
      v_shipment->'destination'
    )
    RETURNING * INTO v_inserted_ship;

    v_shipments := v_shipments || jsonb_build_array(to_jsonb(v_inserted_ship.*));
  END LOOP;

  INSERT INTO public.transactions (
    order_id, amount, currency, network,
    recipient_wallet_address, expires_at, status
  ) VALUES (
    v_order.id, p_tx_amount, p_tx_currency, p_tx_network,
    p_tx_recipient, p_tx_expires_at, 'PENDING'
  )
  RETURNING * INTO v_transaction;

  RETURN jsonb_build_object(
    'order',       to_jsonb(v_order.*),
    'items',       v_items,
    'shipments',   v_shipments,
    'transaction', to_jsonb(v_transaction.*)
  );
END;
$$;
