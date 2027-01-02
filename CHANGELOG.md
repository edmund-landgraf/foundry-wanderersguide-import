# Changelog

## 0.2.0

### Import

- Warn when a Wanderer's Guide export has no ancestry and the character's enabled books omit Common Core (content source 3). API-created characters default to books `[1, 8, 7]`; core ancestries such as Human live in Common Core ([#166](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/166)).

### Tests and fixtures

- Ingest seventeen campaign-42 gap-test WG exports into `test/fixtures/pcs/` (characters 85–88, 93–94, 96–97, 99–100, 101–103, 104, 107–109).
- Add `test/gap-fixtures.test.mjs` — plan/match/coverage contract for every sanitized export.
- Add `test/tools/sanitize-wg-export.mjs` and `npm run fixtures:ingest-gap`.
- Document expected classes in `test/fixtures/pcs/manifest.mjs`; ingest WG **105**, **106**, **110**, **111** (Guardian, Barbarian, Wizard, Rogue).
- Make `phase-c-export` tests optional when `WandersGuideUI` is not checked out beside this repo (supports alternate path under `wt/bridge-*`).

### Follow-up

- Golden snapshots for PCs **80** and **81** ([#25](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/25)) — need `.foundry.json` captures from a PF2e world. Capture/ingest procedure: `docs/GOLDEN_CAPTURE.md`; `npm run golden:ingest-foundry`.

### UI

- Combat tracker push button row placement and flex layout (commit on `main`).
- Sheet themes color actor-sheet header buttons (Relations Tracker and other header controls) ([#188](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/188)).
- Scope green-fvtt and blue-fvtt backdrop/pause rules to their body class so they do not paint chat, HUD, or a GM Panel theme switcher ([#184](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/184)–[#187](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/187)).

## 0.1.9

Prior releases: see git history and module manifest tags.