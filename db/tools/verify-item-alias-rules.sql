WITH items AS (
  SELECT wg_id, wg_name
  FROM wg_keyword_snapshot
  WHERE source_table = 'item'
),
exact AS (
  SELECT i.wg_id, count(e.entry_id) AS n
  FROM items i
  LEFT JOIN pf2e_catalog_entries e
    ON e.item_kind = 'equipment' AND lower(e.pf2e_name) = lower(i.wg_name)
  GROUP BY i.wg_id
),
unresolved AS (
  SELECT i.wg_id, i.wg_name
  FROM items i
  JOIN exact x ON x.wg_id = i.wg_id
  WHERE x.n = 0
),
legacy AS (
  SELECT u.wg_id
  FROM unresolved u
  JOIN pf2e_catalog_entries e
    ON e.item_kind = 'equipment'
   AND lower(e.pf2e_name) = lower(regexp_replace(u.wg_name, '\s*\(legacy\)\s*$', '', 'i'))
  WHERE u.wg_name ~* '\(legacy\)\s*$'
  GROUP BY u.wg_id
  HAVING count(e.entry_id) = 1
),
punct AS (
  SELECT u.wg_id, u.wg_name, min(e.pf2e_name) AS pf2e_name, count(e.entry_id) AS n
  FROM unresolved u
  JOIN pf2e_catalog_entries e
    ON e.item_kind = 'equipment'
   AND regexp_replace(lower(e.pf2e_name), '[^a-z0-9]+', '', 'g')
     = regexp_replace(lower(u.wg_name), '[^a-z0-9]+', '', 'g')
   AND regexp_replace(lower(u.wg_name), '[^a-z0-9]+', '', 'g') <> ''
  WHERE u.wg_id NOT IN (SELECT wg_id FROM legacy)
  GROUP BY u.wg_id, u.wg_name
)
SELECT p.wg_id, p.wg_name, p.pf2e_name,
       EXISTS (
         SELECT 1 FROM wg_pf2e_catalog_matches m
         WHERE m.source_table = 'item' AND m.wg_id = p.wg_id AND m.evidence_ref LIKE '[item-punct]%'
       ) AS already_matched
FROM punct p
WHERE p.n = 1
ORDER BY already_matched, p.wg_id;
