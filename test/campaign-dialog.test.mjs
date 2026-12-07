import test from "node:test";
import assert from "node:assert/strict";
import { resolveCampaignArt, selectCampaignArtLevel } from "../scripts/campaign.js";
import { addSheetHeaderButtons, campaignRequestToken, exportHandoffMessage, importFailureMessage, sheetImportTarget } from "../scripts/dialog.js";
import { readFileSync } from "node:fs";

test("campaign art updates the tagged or initial level, not whichever level is first", () => {
  const scene = {
    initialLevel: "imported",
    levels: {
      contents: [
        { id: "gm", background: { src: "gm.png" }, flags: {} },
        { id: "imported", background: { src: "old.png" }, flags: { "foundry-wanderersguide-import": { art: true } } },
      ],
    },
  };
  assert.equal(selectCampaignArtLevel(scene).id, "imported");
  const legacy = {
    initialLevel: "imported",
    levels: { contents: [{ id: "gm" }, { id: "imported" }] },
  };
  assert.equal(selectCampaignArtLevel(legacy).id, "imported");
  const ambiguous = { levels: { contents: [{ id: "a" }, { id: "b" }] } };
  assert.equal(selectCampaignArtLevel(ambiguous), null);
});

test("extensionless campaign art is downloaded, and a failed download is skipped", async () => {
  const campaign = { id: 7, imageUrl: "https://encrypted-tbn0.gstatic.com/images?q=tbn" };
  const saved = await resolveCampaignArt(campaign, "http://127.0.0.1:8000/functions/v1", async () => "wg-avatars/campaign-7.jpg");
  assert.equal(saved.src, "wg-avatars/campaign-7.jpg");
  assert.equal(saved.notice, null);
  const skipped = await resolveCampaignArt(campaign, "http://127.0.0.1:8000/functions/v1", async () => null);
  assert.equal(skipped.src, null);
  assert.match(skipped.notice, /skipped/);
  const direct = await resolveCampaignArt({ id: 7, imageUrl: "https://h/storage/banner.png" }, "http://127.0.0.1:8000/functions/v1", async () => { throw new Error("should not download"); });
  assert.equal(direct.src, "https://h/storage/banner.png");
});

test("a slower campaign response cannot replace the campaign the user selected later", async () => {
  const gate = campaignRequestToken();
  const first = gate.start("A");
  const second = gate.start("B");
  let shown = null;
  const apply = async (req, delay, payload) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (gate.isCurrent(req, "B")) shown = payload;
  };
  await Promise.all([apply(first, 30, "A"), apply(second, 5, "B")]);
  assert.equal(shown, "B");
  assert.equal(gate.isCurrent(first, "B"), false);
});

test("the sheet button is only for a character the user can update", () => {
  const user = { id: "u" };
  const npc = { type: "npc", canUserModify: () => true };
  assert.equal(sheetImportTarget(npc, user), null);
  const locked = { type: "character", canUserModify: () => false, flags: {} };
  assert.equal(sheetImportTarget(locked, user), null);
  const linked = { type: "character", canUserModify: () => true, flags: { "foundry-wanderersguide-import": { wgId: 42 } } };
  assert.deepEqual(sheetImportTarget(linked, user), { wgId: 42 });
  const app = { actor: linked, user };
  const buttons = [{ class: "configure" }, { class: "close" }];
  assert.equal(addSheetHeaderButtons(app, buttons, { user, importLabel: "Import", exportLabel: "Export" }), true);
  assert.deepEqual(buttons.map((button) => button.class), ["configure", "wgi-import", "wgi-export", "close"]);
  assert.equal(addSheetHeaderButtons(app, buttons, { user }), false);
  assert.equal(addSheetHeaderButtons({ actor: npc }, [{ class: "close" }], { user }), false);
  const handoff = exportHandoffMessage({ status: "connected", ownsLease: true }, "Yutrexxvb");
  assert.match(handoff, /Import from Foundry/);
  assert.equal(/updated|exported/i.test(handoff), false);
  assert.match(exportHandoffMessage({ status: "disabled", reason: "Set a code." }), /Set a code/);
});

test("export failures are not labeled as planning failures", () => {
  const cancelled = Object.assign(new Error("WorkerRequestCancelled"), { phase: "export" });
  assert.match(importFailureMessage(cancelled), /Wanderer's Guide export failed/);
  assert.match(importFailureMessage(cancelled), /out of memory/);
  assert.match(importFailureMessage({ phase: "export", message: "HTTP 500" }), /export failed/);
  assert.doesNotMatch(importFailureMessage({ phase: "export", message: "HTTP 500" }), /planning/);
  assert.match(importFailureMessage(new Error("plan invalid, nothing written")), /failed during planning/);
  assert.equal(importFailureMessage({ rollback: { restored: true } }), "All changes were rolled back; the actor is as it was before the import.");
  assert.match(importFailureMessage({ rollback: { restored: false, backup: "Actor.abc" } }), /WG backup/);
  assert.match(importFailureMessage({ rollback: { restored: false, restoreError: "actor.update failed", backupError: "create failed" } }), /Restore failed \(actor.update failed\)/);
  assert.match(importFailureMessage({ rollback: { restored: false, restoreError: "actor.update failed", backupError: "create failed" } }), /no backup could be created \(create failed\)/);
});

test("release packaging keeps the match catalog and not the private database", () => {
  const script = readFileSync(new URL("../tools/release-module.ps1", import.meta.url), "utf8");
  assert.match(script, /data\/match-catalog\.json/);
  assert.match(script, /schemaVersion/);
  assert.doesNotMatch(script, /data\/\*\.sqlite|wgi_rules/);
});
