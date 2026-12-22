-- RPC lockdown and shipping hardening
--
-- The API reaches Postgres only through the service-role key, and the web app
-- never talks to Supabase directly. Every function in the public schema is
-- therefore callable by service_role alone. Until now they were executable by
-- PUBLIC, which PostgREST exposes to anon and authenticated callers: SECURITY
-- DEFINER functions such as create_order_with_items and request_withdrawal
-- bypass RLS, so anyone holding the public anon key could invoke them.

DO $$
DECLARE
  fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS signature
    FROM   pg_proc p
    JOIN   pg_namespace n ON n.oid = p.pronamespace
    WHERE  n.nspname = 'public'
      AND  p.prokind IN ('f', 'p')
      AND  NOT EXISTS (
             SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'
           )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.signature);
  END LOOP;
END $$;

ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;

-- A SECURITY DEFINER function resolves unqualified names through the caller's
-- search_path, which lets a caller shadow tables or functions. Pin it for the
-- two functions this feature owns.
DO $$
DECLARE
  fn RECORD;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS signature
    FROM   pg_proc p
    JOIN   pg_namespace n ON n.oid = p.pronamespace
    WHERE  n.nspname = 'public'
      AND  p.proname IN ('create_order_with_items', 'claim_shipment_booking')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn.signature);
  END LOOP;
END $$;

-- One Terminal shipment maps to exactly one row. The repositories read these
-- with maybeSingle(), which errors on duplicates, so make the database enforce it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.order_shipments
    WHERE  terminal_shipment_id IS NOT NULL
    GROUP  BY terminal_shipment_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'order_shipments holds duplicate terminal_shipment_id values; resolve them before applying this migration';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.order_returns
    WHERE  terminal_shipment_id IS NOT NULL
    GROUP  BY terminal_shipment_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'order_returns holds duplicate terminal_shipment_id values; resolve them before applying this migration';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_order_shipments_terminal_shipment
  ON public.order_shipments (terminal_shipment_id)
  WHERE terminal_shipment_id IS NOT NULL;

DROP INDEX IF EXISTS public.idx_order_shipments_terminal_shipment;

CREATE UNIQUE INDEX IF NOT EXISTS ux_order_returns_terminal_shipment
  ON public.order_returns (terminal_shipment_id)
  WHERE terminal_shipment_id IS NOT NULL;

DROP INDEX IF EXISTS public.idx_order_returns_terminal;
