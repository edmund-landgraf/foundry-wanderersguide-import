import test from "node:test";
import assert from "node:assert/strict";
import { compendiumReviewHtml } from "../scripts/importer.js";

test("compendium review renders matched entries as Foundry content links", () => {
  const html = compendiumReviewHtml([
    {
      kind: "ancestry",
      name: "Battlezoo Dragon",
      match: {
        name: "Battlezoo Dragon",
        uuid: "Compendium.battlezoo.ancestries.Item.dragon",
      },
    },
    {
      kind: "feat",
      name: "Unmatched Feat",
      match: null,
    },
  ]);
  assert.match(html, /Compendium matches/);
  assert.match(html, /data-uuid="Compendium\.battlezoo\.ancestries\.Item\.dragon"/);
  assert.match(html, /Battlezoo Dragon/);
  assert.doesNotMatch(html, /Unmatched Feat/);
});

test("compendium review is empty when nothing matched", () => {
  assert.equal(compendiumReviewHtml([{ kind: "ancestry", name: "Missing", match: null }]), "");
});
