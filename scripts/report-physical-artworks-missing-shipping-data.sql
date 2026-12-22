SELECT
  a.id,
  a.slug,
  a.title,
  a.status,
  a.creator_id,
  ARRAY_REMOVE(ARRAY[
    CASE WHEN NOT (COALESCE((a.physical_details ->> 'length')::numeric, 0) > 0) THEN 'length' END,
    CASE WHEN NOT (COALESCE((a.physical_details ->> 'width')::numeric, 0) > 0) THEN 'width' END,
    CASE WHEN NOT (COALESCE((a.physical_details ->> 'height')::numeric, 0) > 0) THEN 'height' END,
    CASE WHEN NOT (COALESCE((a.physical_details ->> 'weight')::numeric, 0) > 0) THEN 'weight' END
  ], NULL) AS missing_fields
FROM public.artworks a
WHERE a.artwork_format = 'PHYSICAL'
  AND a.listing_type = 'MARKETPLACE'
  AND a.status = 'PUBLISHED'
  AND (
    a.physical_details IS NULL
    OR NOT (COALESCE((a.physical_details ->> 'length')::numeric, 0) > 0)
    OR NOT (COALESCE((a.physical_details ->> 'width')::numeric, 0) > 0)
    OR NOT (COALESCE((a.physical_details ->> 'height')::numeric, 0) > 0)
    OR NOT (COALESCE((a.physical_details ->> 'weight')::numeric, 0) > 0)
  )
ORDER BY a.created_at DESC;
