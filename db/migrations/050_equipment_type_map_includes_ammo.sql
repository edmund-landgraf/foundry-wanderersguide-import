-- PF2e ammunition documents (Sling Bullets, Arrows, Bolts) use item type "ammo".
-- The exported type-map replaced KIND_TYPES and omitted ammo, so those items
-- missed even when the compendium slug matched (issue #181).
UPDATE compendium_match_rules
SET payload = jsonb_set(payload, '{equipment}', payload->'equipment' || '["ammo"]'::jsonb),
    notes = 'Allowed PF2e document types by WG entry kind. Equipment includes ammo (PF2e 8.6.1+).'
WHERE ruleset_id = 'pf2e-remaster'
  AND item_kind = '*'
  AND rule_key = 'type-map'
  AND NOT (payload->'equipment' ? 'ammo');

UPDATE rule_definitions
SET payload = jsonb_set(payload, '{equipment}', payload->'equipment' || '["ammo"]'::jsonb),
    notes = 'Allowed PF2e item types by planned entry kind. Equipment includes ammo.',
    updated_at = now()
WHERE rule_key = 'mapping.kind_types'
  AND NOT (payload->'equipment' ? 'ammo');

UPDATE rule_definitions
SET payload = jsonb_set(payload, '{values}', payload->'values' || '["ammo"]'::jsonb),
    notes = 'Pack item types indexed for matching, including ammo.',
    updated_at = now()
WHERE rule_key = 'importer.pack_types'
  AND NOT (payload->'values' ? 'ammo');
