-- Re-apply the VPS item alias pass after 049 exact matching.
-- Only unresolved item rows are eligible. A hit must be unique in equipment.
-- [item-legacy]: strip a trailing "(legacy)" and match the remaster name.
-- [item-punct]: letters and digits match after punctuation is removed.

WITH legacy AS (
  SELECT m.match_id, e.entry_id, e.pf2e_name, e.source_path,
         count(*) OVER (PARTITION BY m.wg_id) AS n
  FROM wg_pf2e_catalog_matches m
  JOIN pf2e_catalog_entries e
    ON e.item_kind = 'equipment'
   AND lower(e.pf2e_name) = lower(regexp_replace(m.wg_name, '\s*\(legacy\)\s*$', '', 'i'))
  WHERE m.source_table = 'item'
    AND m.status = 'unresolved'
    AND m.wg_name ~* '\(legacy\)\s*$'
)
UPDATE wg_pf2e_catalog_matches m
SET entry_id = legacy.entry_id,
    pf2e_name = legacy.pf2e_name,
    match_strategy = 'alias',
    status = 'active',
    candidate_count = 1,
    evidence_ref = '[item-legacy] unique equipment name after stripping trailing (legacy)'
FROM legacy
WHERE m.match_id = legacy.match_id
  AND legacy.n = 1;

WITH punct AS (
  SELECT m.match_id, e.entry_id, e.pf2e_name,
         count(*) OVER (PARTITION BY m.wg_id) AS n
  FROM wg_pf2e_catalog_matches m
  JOIN pf2e_catalog_entries e
    ON e.item_kind = 'equipment'
   AND regexp_replace(lower(e.pf2e_name), '[^a-z0-9]+', '', 'g')
     = regexp_replace(lower(m.wg_name), '[^a-z0-9]+', '', 'g')
   AND regexp_replace(lower(m.wg_name), '[^a-z0-9]+', '', 'g') <> ''
  WHERE m.source_table = 'item'
    AND m.status = 'unresolved'
)
UPDATE wg_pf2e_catalog_matches m
SET entry_id = punct.entry_id,
    pf2e_name = punct.pf2e_name,
    match_strategy = 'alias',
    status = 'active',
    candidate_count = 1,
    evidence_ref = '[item-punct] unique equipment slug; letters match after punctuation is removed'
FROM punct
WHERE m.match_id = punct.match_id
  AND punct.n = 1;
