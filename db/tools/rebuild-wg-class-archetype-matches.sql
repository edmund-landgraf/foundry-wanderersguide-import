-- Rebuild class_archetype catalog matches from wg_source_entity_snapshot.
-- PF2e stores these as class features. Keep them separate from ordinary archetypes
-- and dedication feats.
-- Rules, first hit wins:
--   exact: WG name equals the PF2e class-feature name
--   class-suffix: "Flexible Spellcaster - Wizard" also tries "Flexible Spellcaster"
--   way-of: "Spellshot" also tries "Way of the Spellshot"
-- A candidate must be unique and, when both sides have a class, that class must agree.
-- 0 candidates => unresolved. More than 1 => ambiguous. No dedication-feat fallback.

DELETE FROM wg_pf2e_catalog_matches WHERE source_table = 'class_archetype';

WITH wg AS (
  SELECT
    s.wg_id,
    s.wg_name,
    NULLIF(s.row_data->>'class_id', '')::bigint AS wg_class_id,
    class_entry.pf2e_slug AS pf2e_class
  FROM wg_source_entity_snapshot s
  LEFT JOIN wg_pf2e_catalog_matches class_match
    ON class_match.source_table = 'class'
   AND class_match.wg_id = NULLIF(s.row_data->>'class_id', '')::bigint
   AND class_match.status = 'active'
  LEFT JOIN pf2e_catalog_entries class_entry
    ON class_entry.entry_id = class_match.entry_id
  WHERE s.source_table = 'class_archetype'
),
candidates AS (
  SELECT wg_id, wg_name, pf2e_class, wg_name AS candidate, 'exact'::text AS rule, 1 AS rule_rank
  FROM wg
  UNION ALL
  SELECT wg_id, wg_name, pf2e_class, btrim(split_part(wg_name, ' - ', 1)), 'class-suffix', 2
  FROM wg
  WHERE wg_name LIKE '% - %'
    AND btrim(split_part(wg_name, ' - ', 1)) <> ''
  UNION ALL
  SELECT wg_id, wg_name, pf2e_class, 'Way of the ' || wg_name, 'way-of', 3
  FROM wg
),
hits AS (
  SELECT
    c.wg_id,
    c.wg_name,
    c.rule,
    c.rule_rank,
    e.entry_id,
    e.pf2e_name,
    e.source_path,
    count(*) OVER (PARTITION BY c.wg_id, c.rule) AS n
  FROM candidates c
  JOIN pf2e_catalog_entries e
    ON e.item_kind = 'classfeature'
   AND lower(e.pf2e_name) = lower(c.candidate)
   AND (e.class_id IS NULL OR c.pf2e_class IS NULL OR e.class_id = c.pf2e_class)
),
picked AS (
  SELECT DISTINCT ON (wg_id)
    wg_id, wg_name, rule, n, entry_id, pf2e_name, source_path
  FROM hits
  ORDER BY wg_id, rule_rank, entry_id
)
INSERT INTO wg_pf2e_catalog_matches (
  source_table, wg_id, wg_name, wg_type, entry_id, pf2e_name,
  match_strategy, status, candidate_count, evidence_ref
)
SELECT
  'class_archetype',
  wg.wg_id,
  wg.wg_name,
  'class_archetype',
  CASE WHEN picked.n = 1 THEN picked.entry_id END,
  CASE WHEN picked.n = 1 THEN picked.pf2e_name END,
  CASE
    WHEN picked.wg_id IS NULL THEN 'unresolved'
    WHEN picked.n > 1 THEN 'unresolved'
    WHEN picked.rule = 'exact' THEN 'exact'
    ELSE 'alias'
  END,
  CASE
    WHEN picked.wg_id IS NULL THEN 'unresolved'
    WHEN picked.n > 1 THEN 'ambiguous'
    ELSE 'active'
  END,
  coalesce(picked.n, 0),
  CASE
    WHEN picked.wg_id IS NULL THEN 'no PF2e classfeature for class_archetype#' || wg.wg_id
    WHEN picked.n > 1 THEN picked.n || ' PF2e classfeatures match class_archetype#' || wg.wg_id || ' via ' || picked.rule
    ELSE 'PF2e classfeature ' || picked.source_path || ' [' || picked.rule || ']'
  END
FROM wg
LEFT JOIN picked ON picked.wg_id = wg.wg_id;

UPDATE mapping_domain_inventory
SET wg_row_count = (SELECT count(*) FROM wg_source_entity_snapshot WHERE source_table = 'class_archetype'),
    pf2e_row_count = (SELECT count(*) FROM pf2e_catalog_entries WHERE item_kind = 'classfeature'),
    active_match_count = (SELECT count(*) FROM wg_pf2e_catalog_matches WHERE source_table = 'class_archetype' AND status = 'active'),
    status = 'active',
    notes = 'Matched to PF2e class features. Kept separate from ordinary archetypes and dedication feats.'
WHERE domain_id = 'class-archetype';
