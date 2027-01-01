# Capturing golden Foundry fixtures

Golden tests (`test/golden.test.mjs`) freeze the pure import pipeline for each PC in `test/golden/lib.mjs`. Each golden PC needs:

1. `test/fixtures/pcs/<id>.json` — sanitized Wanderer's Guide v4 export.
2. `test/fixtures/pcs/<id>.foundry.json` — live PF2e **compendium index rows** for every matched plan entry, plus `summarizeActor()` of the **imported** actor.
3. `test/golden/<id>.json` — snapshot from `npm run golden:update`.

Do **not** invent Compendium UUIDs or actor item lists. The index must come from `game.packs` in a running Foundry world (the same path `compendiumIndex()` uses). Actor summaries from screenshots or hand-written sheets are not enough: they lack source UUIDs and PF2e granted children.

PCs **80** (Summoner) and **81** (Necromancer) already have sanitized exports. They stay in `PENDING_GOLDEN_IDS` until their `.foundry.json` files exist; `PCS` then includes them automatically.

## How the existing eight files were made

The committed `63`, `64`, `66`, `71`, `72`, `74`, `76`, and `78` `.foundry.json` files were captured on **2026-10-27** from local Foundry **v14** / PF2e **8.6.1**. Each file is `{ note, index, actor }`:

- `index[]`: `{ type, slug, name, level, uuid }` for matched items only (not the full pack).
- `actor`: `summarizeActor()` — name, level, hpMax, attributes, languages, and a slim item list (`type`, `name`, `slug`, `kind`, `wgContentId`, `ours`, `rank`, `entryMode`, `runes`, `material`).

`test/golden/update.mjs` then ran `goldenFor(id)`: `buildPlan` → `matchEntries` against that index → preview/diff/parity HTML.

## Prerequisites for 80 and 81

- Foundry with this module and **PF2e** (verified range in `module.json`; include **Impossible Magic** content so Summoner/Necromancer class items resolve).
- Import the character from the in-repo fixture (or a fresh slim export) so the actor has `flags.foundry-wanderersguide-import.wgId`.
- Impossible Magic packs must be available for class, feats, and spells those PCs match.

## Capture in the Foundry console (GM)

After a successful import of PC `80` or `81`:

```js
const exp = await (await fetch("modules/foundry-wanderersguide-import/test/fixtures/pcs/80.json")).json();
await game.modules.get("foundry-wanderersguide-import").api.captureGoldenFromWorld(80, exp);
```

Repeat with `81`. The call downloads `<id>.foundry.json`. If the module folder in Foundry does not include `test/fixtures`, paste the export JSON (the committed fixture) as `exp` instead of fetching it.

## Ingest on the repo side

```
node test/tools/ingest-foundry-golden.mjs --update path/to/80.foundry.json path/to/81.foundry.json
```

That validates (Compendium UUIDs, `summarizeActor` shape, no `user_id` / API keys), copies into `test/fixtures/pcs/`, and runs `npm run golden:update`. Review the diff: **63–78 goldens must be unchanged.** Commit the new `.foundry.json` files, `test/golden/80.json`, and `test/golden/81.json`.

Without `--update`:

```
node test/tools/ingest-foundry-golden.mjs path/to/80.foundry.json
npm run golden:update
npm test
```

## Sanitized WG exports

If you re-export from `wgui-export-character-slim`:

```
npm run fixtures:ingest-gap -- 80 /path/to/80.raw.json 81 /path/to/81.raw.json
```

(`test/tools/sanitize-wg-export.mjs`: drop `user_id`, timestamps, API clients, library dumps.)

## Adding the next PC

1. Sanitize the WG export into `test/fixtures/pcs/<id>.json`.
2. Add `<id>` to `PENDING_GOLDEN_IDS` in `test/golden/lib.mjs` if it is not already listed.
3. Import in Foundry, capture with `captureGoldenFromWorld`, ingest with `--update`.
4. Commit fixtures + goldens only if older goldens are unchanged.
