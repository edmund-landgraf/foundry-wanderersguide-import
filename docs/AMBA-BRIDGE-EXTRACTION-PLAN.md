# Foundry AMBA Bridge extraction plan

Related issue: [#167](https://github.com/edmund-landgraf/foundry-wanderersguide-import/issues/167)

## Executive estimate

This is a medium-sized extraction, not a rewrite.

Estimated effort for one engineer:

| Phase | Estimate |
| --- | ---: |
| Confirm ownership, module boundary, and migration contract | 0.5–1 day |
| Create the standalone repository/module shell | 0.5–1 day |
| Move the bridge runtime, tests, docs, styles, and release metadata | 1–2 days |
| Rewire AMBA and PF2 Import integration points | 1–2 days |
| Update manifests, bundle/install pages, and release automation | 1–2 days |
| Regression testing and live Foundry smoke test | 1–2 days |
| **Total** | **4.5–9 working days** |

A realistic target is **about one week** if the destination repository and module id are decided up front. Add another **1–3 days** if existing users need a compatibility shim, settings migration, or a staged deprecation release.

This estimate assumes the bridge behavior stays unchanged. Adding new bridge features during the move will extend the schedule.

## Important ownership finding

The current bridge implementation is not primarily inside the WGUI character-import source tree. The current implementation is at:

`edmund-landgraf/AdventureMakerByAct/foundry/amba-bridge/`

The WGUI Import repository currently participates mainly as a distribution/manifest host for related Foundry modules, including the AMBA Bridge manifest. The extraction therefore has two parts:

1. Move release ownership and documentation out of the WGUI Import distribution.
2. Move or mirror the bridge source into a dedicated repository, then make AMBA and the Foundry module index point there.

The three final module boundaries should be:

- `foundry-pf2-import`: PF2 Search/bestiary creature and item import.
- `foundry-wanderersguide-import`: Wanderer's Guide player-character import and its separate reverse relay.
- `foundry-amba-bridge`: AMBA publishing, pending events, scenes, actors, tokens, journals, shop manifests, and optional PF2 Import integration.

## Current bridge inventory

The current bridge subtree contains approximately **34 files and 420 KB**:

- 21 runtime scripts, including publishing, creature refresh/revision, tokens, art, pending events, playlists, chat, narration, journals, and the WGUI relay.
- 5 test files.
- 2 installation documents.
- `module.json`, language strings, styles, README, changelog, and release instructions.

The largest area is the runtime publisher code, so the main risk is integration behavior rather than file copying.

## Extraction plan

### 1. Freeze the boundary

Before moving files, document what belongs to the bridge:

- AMBA publish/pickup protocol.
- Foundry scene, actor, token, journal, note, playlist, and chat application.
- Pending-event polling and acknowledgements.
- Shop manifest import.
- Creature lookup/art fallback used by AMBA publishing.
- Optional calls into `foundry-pf2-import`.

Keep out:

- Wanderer's Guide character export/import logic.
- WGUI API-key settings and character flags.
- PF2 Import parser, compendium matching, and actor deduplication implementation.
- Shared code that is not required at runtime by the bridge.

Any genuinely shared helper should be copied into the new module with a clear owner or moved to a separately versioned shared package. Avoid a runtime dependency on the WGUI module.

### 2. Choose the module identity and repository

Decide these before the first move:

- Destination repository name, preferably `foundry-amba-bridge`.
- Foundry module id, preferably `foundry-amba-bridge` or another permanent id.
- Whether the existing bridge module id is already installed anywhere.
- Foundry minimum and verified versions.
- Release tag format and manifest URL.
- Whether the old package remains as a short-lived compatibility shell.

Do not silently rename a module id if it already has world settings or flags. If a rename is necessary, provide a migration release or a documented uninstall/install procedure.

### 3. Create the standalone module shell

Create the destination repository with:

- `module.json`.
- ES module entrypoint.
- Styles and language files.
- README and owner installation guide.
- Changelog and release instructions.
- GitHub Actions/package ZIP workflow.
- Tests and a minimal development harness.

The standalone module must load without WGUI Import installed.

### 4. Move the runtime and tests

Move the bridge-owned files from the current `foundry/amba-bridge/` subtree:

- Runtime scripts.
- Publisher helpers.
- Art/token fallback.
- Pending events.
- Scene/encounter helpers.
- Tests.
- Styles, language, docs, and release metadata.

Preserve history where practical. If Git history cannot be preserved cleanly across repositories, record the source commit and original paths in the new README.

### 5. Make optional integrations explicit

The bridge should discover integrations at runtime:

- `foundry-pf2-import` is optional.
- Creature publishing may call `api.importMonster`.
- Shop/manifest publishing may call `api.importManifest`.
- If PF2 Import is absent, report a clear actionable error only for operations that need it.
- The bridge must not import or depend on WGUI character-import settings, flags, or APIs.

Keep the existing PF2 Search base URL behavior, but document the difference between the server-side AMBA `PF2E_API_BASE`, the Foundry-side PF2 Import `source`/`baseUrl` settings, and the public PF2 Search URL used for assets and links.

### 6. Update the producers and distribution

Update:

- AdventureMakerByAct's bridge source/build references.
- AMBA/amba-bridge deployment and installer docs.
- Hosted module manifests.
- The Foundry suite/bundle installer.
- The WGUI Import README and related manifest table.
- Integration/SEO pages that currently describe the bridge as part of the WGUI distribution.
- Any release scripts that package the bridge from the old location.

The WGUI repo should retain only a clear pointer or migration note, not the bridge implementation or a misleading ownership claim.

### 7. Compatibility and migration

Choose one path:

**Preferred if the bridge has not shipped widely:** publish the new module as the replacement and document a clean install.

**Required if users have the old module installed:** publish a one-release compatibility layer that warns about the new module, preserves or migrates settings, does not create duplicate bridge event listeners, points users to the new manifest, and is removed after the migration window.

Check for world flags, settings keys, module-scoped folders, and any stored pending-event state before deleting the old code.

### 8. Test and release

Automated checks:

- Bridge test suite passes in the new repository.
- The bridge loads with WGUI Import absent.
- The bridge loads with PF2 Import absent.
- PF2 Import integration reports a clear missing-module error.
- Shop push remains GM-only.
- Pending-event acknowledgements remain idempotent.
- Existing scene/actor/token/journal behavior is unchanged.
- Manifest URLs and release ZIP contents are correct.

Manual Foundry smoke test:

1. Install only AMBA Bridge.
2. Receive a basic AMBA publish.
3. Verify scenes, actors, tokens, journals, notes, and playlists.
4. Test a pending event and acknowledgement.
5. Install PF2 Import and test creature import/art fallback.
6. Remove PF2 Import and verify non-PF2 bridge features still work.
7. Install WGUI Import separately and verify PC import is unaffected.
8. Test upgrade from the old distribution if a compatibility shell is shipped.

## Suggested PR sequence

1. **Plan and ownership PR** — destination repo decision, module id, inventory, and contract.
2. **New repository/module shell PR** — manifest, release workflow, README, and test harness.
3. **Runtime move PR** — bridge code, tests, styles, language, and docs.
4. **Integration PR** — AMBA and PF2 Import optional-integration rewiring.
5. **Distribution PR** — hosted manifests, bundle/install pages, WGUI pointer/migration note.
6. **Removal/deprecation PR** — remove the old bridge packaging after the migration window.

## Main risks

- Accidentally changing the Foundry module id and orphaning existing settings.
- Leaving a hidden dependency on WGUI Import or its shared settings.
- Shipping two bridge listeners in the same world during migration.
- Breaking the AMBA pending-event acknowledgement contract.
- Mixing server-side PF2 Search configuration with Foundry browser-side PF2 Import configuration.
- Updating the hosted manifest before the new release ZIP is available.
- Treating the extraction as a chance to change behavior, making regression diagnosis harder.

## Definition of done

The extraction is complete when the three modules can be installed, enabled, upgraded, and tested independently; AMBA Bridge has its own repository, manifest, release artifact, and documentation; PF2 Import remains an optional integration; WGUI Import contains no bridge runtime dependency; and the old installation path has a clear migration or deprecation story.

