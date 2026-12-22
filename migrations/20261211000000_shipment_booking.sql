-- Supports automated Terminal booking.
--
--   * courier_service_type gains PRIORITY so the buyer's chosen tier is stored as is
--   * order_shipments.terminal_refs keeps the Terminal address/parcel ids created
--     so far, letting a retry resume instead of creating duplicates
--   * order_shipments.last_error_code is the machine-readable reason a booking
--     needs attention (last_error stays free text for admins)
--   * claim_shipment_booking atomically moves a shipment to BOOKING so two
--     workers can never book the same shipment

ALTER TYPE courier_service_type ADD VALUE IF NOT EXISTS 'PRIORITY';

ALTER TABLE public.order_shipments
  ADD COLUMN IF NOT EXISTS terminal_refs    JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS last_error_code  TEXT;

CREATE OR REPLACE FUNCTION public.claim_shipment_booking(p_shipment_id UUID)
RETURNS SETOF public.order_shipments
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.order_shipments
  SET    status     = 'BOOKING',
         attempts   = attempts + 1,
         updated_at = NOW()
  WHERE  id = p_shipment_id
    AND (
      status IN ('PENDING_BOOKING', 'NEEDS_ADDRESS_FIX', 'AWAITING_FUNDING', 'FAILED')
      OR (status = 'BOOKING' AND updated_at < NOW() - INTERVAL '10 minutes')
    )
  RETURNING *;
$$;
