# WGI seeded PC database

This database is a deterministic, API-key-free staging area for testing the Wanderer's Guide → Foundry import pipeline.

It does not replace the raw WG export and it does not replace Foundry/PF2e's rules engine. It gives us a durable snapshot, a decomposed view of the source data, a prerequisite/decision surface, and an explicit Foundry plan that can be reviewed before anything is applied.

## Database

The development database is PostgreSQL:

```text
database: wgi_rules
schema:   public
```

The database is separate from other application databases and is only reachable locally on its host. The Foundry module must not connect directly to PostgreSQL; a future read-only service/API should expose selected snapshots or plans.

## Source and projections

`test_pc_fixtures` stores the complete sanitized WG v4 JSON export as immutable `jsonb`. The original eight fixtures are PCs 63, 64, 66, 71, 72, 74, 76, and 78; current table row counts are listed in the top-level README.

`test_pc_summary` is a convenience view over the raw snapshot. It exposes the WG ID, name, class, ancestry, level, and export version.

`deconstruct_test_pc(fixture_key)` rebuilds the normalized projection for one fixture. It creates one `pc_import_runs` row and populates:

- `pc_sources`: character/content source paths and raw subtrees.
- `pc_selections`: every `operation_data.selections` key and WG answer.
- `pc_items`: inventory and feat/feature records.
- `pc_spells`: normal, focus, and innate spell records when present in the export shape.
- `pc_dependencies`: prerequisite rows; currently reserved for the rules-check phase.
- `pc_import_decisions`: explicit user or evidence-backed decisions; initially empty.
- `pc_foundry_plan`: reviewable source and selection actions; initially `planned`.
- `pc_validation_results`: decomposition checks and the not-yet-run Foundry application check.

The raw snapshot is retained so the projection can be rebuilt after a parser or schema change.

## Tables

```text
test_pc_fixtures       immutable raw WG snapshots
pc_import_runs         one deconstruction/planning run per fixture
pc_sources             source-path inventory
pc_selections          WG choices and resolution state
pc_items               item/feature inventory and PF2e match state
pc_spells              spell inventory and spell-entry target state
pc_dependencies        prerequisite and grant checks
pc_import_decisions    explicit review/evidence decisions
pc_foundry_plan        ordered actions eligible for later Foundry application
pc_validation_results  expected/actual checks
pc_import_logs         best-summary rows plus references to external log files
pc_import_log_highlights concise metrics, choices, warnings, gaps, and validation facts
```

## Rebuild a fixture

From the PostgreSQL container:

```sql
SELECT deconstruct_test_pc('63');
```

The function deletes and rebuilds only the `deconstruct` run for that fixture. It does not modify the raw fixture. Rebuilding is therefore safe for test data, but later applied Foundry runs must retain their own audit records before a run is replaced.

## Intended import flow

1. Load or select an immutable WG JSON snapshot.
2. Create a `pc_import_runs` row.
3. Deconstruct the snapshot into source paths, selections, items, spells, and dependencies.
4. Apply the class/rule registry to produce matches, candidate targets, and prerequisite results.
5. Record every unresolved choice or unsupported mechanic with a reason and evidence reference.
6. Build `pc_foundry_plan` in dependency order.
7. Review the plan and decisions.
8. Apply the plan through the existing safe Foundry writer, including snapshot/rollback behavior.
9. Store validation results after Foundry evaluates PF2e rules.

The database can decide that an action is eligible for review; Foundry remains the final authority for PF2e ChoiceSets, GrantItems, prerequisites, derived values, and rule activation.

## Assumptions and prerequisites

- Exports are sanitized WG v4 JSON and contain no API keys or secrets.
- A raw export is immutable for a given fixture key; a changed export should receive a new fixture key or source hash.
- The ruleset is initially `pf2e-remaster`.
- Normalized projections are rebuildable and may evolve independently of the raw snapshot.
- A future API/service will enforce read-only access for Foundry and must never expose PostgreSQL credentials to the browser.
- The current deconstructor handles the known fixture shapes; new WG export shapes must add fixtures and projection tests.

## Current gaps

- The normalized tables are populated, but the runtime importer does not read them yet.
- `deconstruct_test_pc` resolves names, marks grant provenance, and writes a batched plan. Compendium UUID matching and user decisions are still separate.
- PF2e compendium matching and ChoiceSet legality still happen in the existing Foundry-side code.
- Foundry application, rollback, and post-application parity remain separate from database deconstruction.
- The WG export can omit or fail to refresh changes; the database cannot recover data absent from the snapshot.
- Nested choices without a PF2e target remain unresolved until class-specific evidence and registry rules exist.

## Migration files

- `001_create_wgi_rules_registry.sql`: registry tables.
- `002_seed_pf2e_remaster_classes.sql`: 29 class rows.
- `003_seed_runtime_rule_catalog.sql`: mirror of current hard-coded rule payloads.
- `004_create_test_pc_fixtures.sql`: raw fixture table and summary view.
- `005_create_pc_import_decomposition.sql`: normalized import tables and deconstructor.
- `006_create_compendium_match_registry.sql`: ordered compendium lookup and alias registry.
- `007_create_import_log_summary.sql`: best-log summaries and external-file references.
- `008_create_import_gap_rollup.sql`: best-log gaps, unresolved choices, and warnings by character and feature.
- `009_class_rename_and_plan_batches.sql`: class-scoped renames, grant provenance, and dependency batches.
- `010_seed_registry_lookup_rows.sql`: class identity lookups, shared selection policies, proposed spell-source rows, and narrow registry coverage cases.
- `011_add_lightslayer_oath_mapping.sql`: maps WG Lightslayer Oath to PF2e Oath of the Slayer.
- `012_create_pf2e_class_keywords.sql`: canonical PF2e class keyword catalog.
- `013_create_wg_source_terms.sql`: provenance-preserving snapshot of Wanderer's Guide keyword rows.
- `014_create_wg_pf2e_keyword_matches.sql`: evidence-backed matches over the WG keyword snapshot.
- `015_add_ranger_animal_mappings.sql`: Ranger animal features mapped to separate PF2e items.
- `016_normalize_wg_rule_projection.sql`: indexed projection over `wg_keyword_snapshot`.
- `017_class_feature_mappings.sql`: class-feature mappings that are not exact names.
- `018_feat_mappings.sql`: exact WG to PF2e feat mappings.
- `020_other_pf2e_mappings.sql`: other exact WG to PF2e mappings from the local snapshot and packs.
- `021_create_pf2e_spell_keywords.sql`: PF2e spell domain copied from the local packs.
- `022_match_wg_spells.sql`: exact WG spell matches against that spell domain.
- `023_mapping_domain_inventory.sql`: mapping work queue by source volume.
- `024_create_wg_source_entity_snapshot.sql`: preserves non-keyword WG entities and their native relationship inventory for offline matching.
- `025_seed_exact_wg_class_sources.sql`: records exact WG class IDs against the 29 PF2e class identities; unmatched WG class rows remain unresolved.
- `026_create_pf2e_catalog_registry.sql`: `pf2e_catalog_entries`, `wg_pf2e_catalog_matches`, and related indexes.
- `027_seed_pf2e_catalog_8_6_1.sql`: PF2e 8.6.1 catalog rows. This is the catalog later migrations extend; they do not create a second one.
- `028_build_wg_pf2e_catalog_matches.sql`: exact-name and active-alias resolution, plus the `wg_pf2e_unresolved` view.
- `033_match_catalog_snapshots.sql`: versioned match-catalog snapshots consumed by the Foundry module.
- `034_align_match_rule_suffixes.sql`: add the hyphenated research-field semantic suffix.
- `036_seed_pf2e_bestiary_headers.sql`: PF2e 8.6.1 NPC compendium headers.
- `037_seed_pf2e_pack_headers.sql`: PF2e 8.6.1 pack headers.
- `038_pf2e_catalog_match_fields.sql`: extra match columns on `pf2e_catalog_entries`.
- `039_apply_order.sql`: mirror of the live apply order.
- `040_match_catalog_snapshot_aliases_check.sql`: requires `payload.aliases` to be a JSON array before the row-count check (folded from the removed 035).
- `041_pf2e_catalog_item_kind_check.sql`: re-asserts the catalog `item_kind` check, including the kinds 023 used to allow. Does not create a second catalog.
- `042_reseed_class_keywords_8_6_1.sql`: re-points class keywords at the 8.6.1 catalog.
- `043_wg_rename_aliases.sql`: pattern-derived rename aliases whose targets exist in the catalog.
- `044_semantic_proposed_and_alias_audit.sql`: semantic aliases stay proposed; missing 8.6.1 targets are retired.
- `045_pf2e_grant_rules_8_6_1.sql`: PF2e GrantItem rules from 8.6.1.
- `046_wg_catalog_matches_unresolved.sql`: rebuilds ability-block catalog matches, including explicit unresolved rows.
- `047_drop_unused_pf2e_uuid_columns.sql`: drops unused `pf2e_uuid` columns.
- `048_wg_name_normalized_proposals.sql`: name-normalized match proposals and source-book scope.
- `049_wg_all_tables_catalog_matches.sql`: catalog matches for the other WG content tables.

## Rename and plan functions

`resolve_source_name(ruleset_id, class_id, item_kind, source_name)` returns one lookup candidate. A class alias wins over a global alias. Otherwise it tries a grade swap, then a semantic role suffix, then the exact name. `resolve_run_item_names` stores that candidate on `pc_items` and `pc_spells`. `match_status` becomes `renamed` only for an alias, grade swap, or semantic suffix. An exact name stays `unmatched` until a compendium index exists.

`apply_grant_provenance` marks a child `grant-child` or `rules-selection` when an active `grant_rules` row cites `GrantItem`, `itemGrants`, or `rulesSelections`. Those rows are not second creates.

`build_foundry_plan` replaces `pc_foundry_plan` for the run. Batch 1 is ancestry, background, class, and heritages. Batch 2 is inventory that is still a source item. Batch 3 is other source feats and features. Batch 4 is `link-grant` after the parent. Batch 5 is spells. A row is `create` only when the name was renamed or it is an ABC item. Unmatched and ambiguous rows are `review` with `prerequisite_status = blocked`.

A larger rename list can be loaded into `compendium_match_aliases` with `class_id` set and `status = proposed` until a WG fixture confirms it. `evidence_ref` should name the Pathmuncher source and the confirming fixture. Unverified Pathbuilder strings are not activated.

## Log retention

`pc_import_logs` intentionally stores only a summary and metadata for a log
file: its path or URI, SHA-256, byte count, MIME type, result, and quality
score. The raw JSON, screenshots, and full text remain where the test driver
already writes them. `record_pc_import_log` marks the new candidate as the
best row for its import run and log kind, while retaining the previous row as
an auditable superseded reference. `pc_import_log_highlights` stores concise
facts such as matched counts, unresolved choices, warnings, and parity results.

## Wanderer's Guide keyword snapshot

`node db/tools/match-wg-class-archetypes.mjs [--target vps|local] [--source production|local] [--apply]` copies Wanderer's Guide `class_archetype` rows into `wg_source_entity_snapshot` and matches them to PF2e class features. The default source is production on `vps-ahhh`. The default target is `vps-unwh`. A run without `--apply` writes `db/reports/wg-class-archetype-matches-<target>.json` and does not change the database. These rows are not in `wg_keyword_snapshot`. Snapshot refresh rebuilds the same matches after the item alias pass so a later 049 rebuild does not drop them.

`node db/tools/refresh-wg-keyword-snapshot.mjs [--target vps|local] [--source production|local] [--apply] [--apply-if-changed]` copies changed Wanderer's Guide content rows into `wg_keyword_snapshot`. The default source is production on `vps-ahhh`. The default target is `vps-unwh`. A run without `--apply` writes `db/reports/wg-keyword-snapshot-refresh-<target>.json` and does not change the database. `--apply` backs up the snapshot and match tables, upserts changed rows, rebuilds rule projections, then rebuilds catalog matches, including the item-legacy and item-punct alias pass in `db/tools/rebuild-wg-item-alias-matches.sql`. `--apply-if-changed` writes only when production has added, changed, or removed rows. `db/tools/refresh-wg-keyword-snapshot-nightly.cmd` runs that check for `vps-unwh` and then local `wgi_rules`. When the local snapshot actually changes, the same job regenerates `public/data/foundry-wg-reverse.json` and `data/match-catalog.json`.

## PF2e catalog sync

`node db/tools/sync-pf2e-catalog.mjs <foundryvtt_pf2e> [--apply]` reads the checked-out PF2e packs and compares them with `pf2e_catalog_entries` in `wgi_rules`. A run without `--apply` writes `db/reports/pf2e-<version>-catalog-sync.json` and does not change the database.

Rows match on `source_path`. A Foundry document id is used as a move only when that id is unique in both the packs and the catalog. Content changes update the catalog row and stamp `pf2e_version`. New paths are inserted. Paths missing from the new packs stay in the catalog, because `wg_pf2e_catalog_matches.entry_id` is deleted with the catalog row. NPC headers in `pf2e_bestiary_headers` are updated from the same pass. Grant rules, keyword tables, aliases, and `data/match-catalog.json` are left for review after the report.

Check out the `pf2e-<version>` tag in the Foundry repo first. `node db/tools/upgrade-wgi-rules.mjs <version> <foundryvtt_pf2e> [--apply]` runs that sync only when `system.pf2e.json` is exactly `<version>`. The script talks to the `my-postgres` container on database `wgi_rules`, as `appuser`, or as `WGI_PG_USER` (`postgres` on the VPS).

## Match catalog export

`node db/tools/export-match-catalog.mjs [--out data/match-catalog.json] [--wg-commit <sha>] [--no-db]` reads active rows from `compendium_match_aliases`, from `wg_pf2e_catalog_matches` (where the WG and PF2e names differ after sluggify; priority 200, so curated aliases win), and from `compendium_match_rules`. It builds a versioned snapshot (header: schemaVersion, pf2eVersion taken from `module.json` verified PF2e, wgContentCommit, generatedAt, rowCount, sha256; identity aliases dropped; active rules included and covered by the checksum), inserts it as a row in `match_catalog_snapshots` (migration 033) and writes the same JSON to `data/match-catalog.json`. Apply migration 034 before exporting so the semantic-suffix rule includes `research-field`. The importer uses a loaded catalog's type map and semantic suffixes; a file with no `rules` array keeps the previous built-in lists.

That file is git-ignored and never committed. Generate it locally (migration 033 must be applied; take a `pg_dump` backup first), or restore it from the latest snapshot row:

```
psql -d wgi_rules -Atc "select payload from match_catalog_snapshots where pf2e_version = '8.6.1' order by created_at desc limit 1" > data/match-catalog.json
```

The Foundry module fetches `modules/<module-id>/data/match-catalog.json` at runtime (scripts/match-catalog.js). For an installed module, copy the file into the module folder's `data/`. Without it, or when its `pf2eVersion` does not match the running system, imports still run on exact names only and every alias-dependent miss is reported unresolved ("match catalog not loaded").
