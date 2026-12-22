-- Normalises physical artwork dimension data ahead of shipping integration.
--
--   * physical_details.breadth -> physical_details.width
--   * physical_details.unit defaults to 'cm' when missing
--   * variant option dimensions (a JSON string stored in options[].sku)
--     breadth -> width
--
-- Weight is not backfilled: it was never validated server-side, so listings
-- without it are surfaced by scripts/report-physical-artworks-missing-shipping-data.sql.
-- Run this before deploying the backend that requires width and weight to publish.

UPDATE public.artworks
SET    physical_details = (physical_details - 'breadth')
         || jsonb_build_object('width', physical_details -> 'breadth')
WHERE  jsonb_typeof(physical_details) = 'object'
  AND  physical_details ? 'breadth'
  AND  NOT physical_details ? 'width';

UPDATE public.artworks
SET    physical_details = physical_details - 'breadth'
WHERE  jsonb_typeof(physical_details) = 'object'
  AND  physical_details ? 'breadth';

UPDATE public.artworks
SET    physical_details = physical_details || jsonb_build_object('unit', 'cm')
WHERE  jsonb_typeof(physical_details) = 'object'
  AND  (physical_details ->> 'unit') IS NULL;

CREATE OR REPLACE FUNCTION public.tmp_normalise_variant_dimensions(variants jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  variant   jsonb;
  option    jsonb;
  parsed    jsonb;
  options   jsonb;
  result    jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(variants) <> 'array' THEN
    RETURN variants;
  END IF;

  FOR variant IN SELECT * FROM jsonb_array_elements(variants) LOOP
    IF jsonb_typeof(variant -> 'options') = 'array' THEN
      options := '[]'::jsonb;

      FOR option IN SELECT * FROM jsonb_array_elements(variant -> 'options') LOOP
        IF jsonb_typeof(option -> 'sku') = 'string' AND position('breadth' IN (option ->> 'sku')) > 0 THEN
          BEGIN
            parsed := (option ->> 'sku')::jsonb;
            IF jsonb_typeof(parsed) = 'object' THEN
              IF parsed ? 'width' THEN
                parsed := parsed - 'breadth';
              ELSE
                parsed := (parsed - 'breadth') || jsonb_build_object('width', parsed -> 'breadth');
              END IF;
              option := jsonb_set(option, '{sku}', to_jsonb(parsed::text));
            END IF;
          EXCEPTION WHEN others THEN
            NULL;
          END;
        END IF;
        options := options || jsonb_build_array(option);
      END LOOP;

      variant := jsonb_set(variant, '{options}', options);
    END IF;
    result := result || jsonb_build_array(variant);
  END LOOP;

  RETURN result;
END;
$$;

UPDATE public.artworks
SET    variants = public.tmp_normalise_variant_dimensions(variants)
WHERE  has_variants
  AND  variants::text LIKE '%breadth%';

DROP FUNCTION public.tmp_normalise_variant_dimensions(jsonb);
