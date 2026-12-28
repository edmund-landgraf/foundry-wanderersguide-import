-- 052: Persist merchant/shop import runs and per-item match outcomes.
-- Shop imports are separate from PC imports: one run belongs to one shop,
-- and every source row is retained, including matched, unsupported, and unmatched rows.

BEGIN;

CREATE TABLE IF NOT EXISTS shop_import_runs (
  shop_import_run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shop_key text NOT NULL,
  shop_name text NOT NULL,
  source_system text NOT NULL DEFAULT 'wanderers-guide',
  source_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  bridge_version text,
  foundry_version text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  total_items integer NOT NULL DEFAULT 0,
  matched_items integer NOT NULL DEFAULT 0,
  unmatched_items integer NOT NULL DEFAULT 0,
  unsupported_items integer NOT NULL DEFAULT 0,
  ambiguous_items integer NOT NULL DEFAULT 0,
  notes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_shop_import_runs_shop_time
  ON shop_import_runs (shop_key, started_at DESC);

CREATE TABLE IF NOT EXISTS shop_import_items (
  shop_import_item_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shop_import_run_id bigint NOT NULL
    REFERENCES shop_import_runs(shop_import_run_id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  source_item_id bigint,
  source_name text NOT NULL,
  display_name text,
  normalized_name text,
  quantity integer NOT NULL DEFAULT 1,
  is_formula boolean NOT NULL DEFAULT false,
  source_level integer,
  match_status text NOT NULL
    CHECK (match_status IN ('matched', 'unmatched', 'unsupported', 'ambiguous')),
  failure_code text,
  failure_reason text,
  foundry_uuid text,
  foundry_name text,
  foundry_pack text,
  foundry_slug text,
  raw_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (shop_import_run_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_shop_import_items_run_status
  ON shop_import_items (shop_import_run_id, match_status);

CREATE INDEX IF NOT EXISTS idx_shop_import_items_name
  ON shop_import_items (normalized_name);

CREATE OR REPLACE VIEW shop_import_unmatched AS
SELECT
  r.shop_import_run_id,
  r.shop_key,
  r.shop_name,
  r.started_at,
  i.shop_import_item_id,
  i.sequence,
  i.source_item_id,
  i.source_name,
  i.display_name,
  i.normalized_name,
  i.quantity,
  i.is_formula,
  i.source_level,
  i.match_status,
  i.failure_code,
  i.failure_reason,
  i.foundry_uuid,
  i.foundry_name,
  i.foundry_pack,
  i.foundry_slug
FROM shop_import_runs r
JOIN shop_import_items i ON i.shop_import_run_id = r.shop_import_run_id
WHERE i.match_status <> 'matched';

CREATE OR REPLACE FUNCTION record_shop_import(
  p_shop_key text,
  p_shop_name text,
  p_items jsonb,
  p_source_system text DEFAULT 'wanderers-guide',
  p_source_snapshot jsonb DEFAULT '{}'::jsonb,
  p_bridge_version text DEFAULT NULL,
  p_foundry_version text DEFAULT NULL,
  p_notes jsonb DEFAULT '{}'::jsonb
)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_run_id bigint;
BEGIN
  IF coalesce(trim(p_shop_key), '') = '' THEN
    RAISE EXCEPTION 'p_shop_key is required';
  END IF;
  IF jsonb_typeof(coalesce(p_items, '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'p_items must be a JSON array';
  END IF;

  INSERT INTO shop_import_runs (
    shop_key, shop_name, source_system, source_snapshot,
    bridge_version, foundry_version, notes
  )
  VALUES (
    trim(p_shop_key), coalesce(nullif(trim(p_shop_name), ''), trim(p_shop_key)),
    coalesce(nullif(trim(p_source_system), ''), 'wanderers-guide'),
    coalesce(p_source_snapshot, '{}'::jsonb),
    p_bridge_version, p_foundry_version, coalesce(p_notes, '{}'::jsonb)
  )
  RETURNING shop_import_run_id INTO v_run_id;

  INSERT INTO shop_import_items (
    shop_import_run_id, sequence, source_item_id, source_name, display_name,
    normalized_name, quantity, is_formula, source_level, match_status,
    failure_code, failure_reason, foundry_uuid, foundry_name, foundry_pack,
    foundry_slug, raw_data
  )
  SELECT
    v_run_id,
    coalesce(nullif(x.item->>'sequence', '')::integer, x.ordinality::integer),
    nullif(x.item->>'source_item_id', '')::bigint,
    coalesce(nullif(x.item->>'source_name', ''), x.item->>'display_name', 'Unnamed item'),
    nullif(x.item->>'display_name', ''),
    nullif(x.item->>'normalized_name', ''),
    coalesce(nullif(x.item->>'quantity', '')::integer, 1),
    coalesce((x.item->>'is_formula')::boolean, false),
    nullif(x.item->>'source_level', '')::integer,
    coalesce(nullif(x.item->>'match_status', ''), 'unmatched'),
    nullif(x.item->>'failure_code', ''),
    nullif(x.item->>'failure_reason', ''),
    nullif(x.item->>'foundry_uuid', ''),
    nullif(x.item->>'foundry_name', ''),
    nullif(x.item->>'foundry_pack', ''),
    nullif(x.item->>'foundry_slug', ''),
    coalesce(x.item, '{}'::jsonb)
  FROM jsonb_array_elements(p_items) WITH ORDINALITY AS x(item, ordinality);

  UPDATE shop_import_runs r
  SET completed_at = now(),
      total_items = s.total_items,
      matched_items = s.matched_items,
      unmatched_items = s.unmatched_items,
      unsupported_items = s.unsupported_items,
      ambiguous_items = s.ambiguous_items
  FROM (
    SELECT
      count(*)::integer AS total_items,
      count(*) FILTER (WHERE match_status = 'matched')::integer AS matched_items,
      count(*) FILTER (WHERE match_status = 'unmatched')::integer AS unmatched_items,
      count(*) FILTER (WHERE match_status = 'unsupported')::integer AS unsupported_items,
      count(*) FILTER (WHERE match_status = 'ambiguous')::integer AS ambiguous_items
    FROM shop_import_items
    WHERE shop_import_run_id = v_run_id
  ) s
  WHERE r.shop_import_run_id = v_run_id;

  RETURN v_run_id;
END;
$$;

COMMIT;
