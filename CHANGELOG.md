# Changelog

## 0.2.0 (unreleased)

### Tests and fixtures

- Ingest seventeen campaign-42 gap-test WG exports into `test/fixtures/pcs/` (characters 85–88, 93–94, 96–97, 99–100, 101–103, 104, 107–109).
- Add `test/gap-fixtures.test.mjs` — plan/match/coverage contract for every sanitized export.
- Add `test/tools/sanitize-wg-export.mjs` and `npm run fixtures:ingest-gap`.
- Document expected classes in `test/fixtures/pcs/manifest.mjs`; skip pending exports for WG **105**, **106**, **110**, **111** until JSON is added.
- Make `phase-c-export` tests optional when `WandersGuideUI` is not checked out beside this repo (supports alternate path under `wt/bridge-*`).

### Still open for 0.2.0

- Golden snapshots for PCs **80** and **81** ([#25](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/25)) — need `.foundry.json` captures from a PF2e world.
- Export and ingest WG characters **105**, **106**, **110**, **111** (Guardian, Barbarian, Wizard, Rogue).

### UI

- Combat tracker push button row placement and flex layout (commit on `main`).

## 0.1.9

Prior releases: see git history and module manifest tags.