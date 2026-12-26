import test from "node:test";
import assert from "node:assert/strict";
import { matchEntries, missReport } from "../scripts/mapping.js";

test("third-party ancestries import when the PF2e ancestry is installed", () => {
  const entry = {
    kind: "ancestry",
    packType: "ancestry",
    name: "Battlezoo Dragon",
    slug: "battlezoo-dragon",
  };
  const [matched] = matchEntries([entry], [{
    type: "ancestry",
    name: "Battlezoo Dragon",
    slug: "battlezoo-dragon",
    uuid: "Compendium.battlezoo.ancestries.Item.dragon",
  }]);
  assert.equal(matched.via, "slug");
  assert.equal(matched.match.uuid, "Compendium.battlezoo.ancestries.Item.dragon");
  assert.deepEqual(missReport([matched]), []);
});

test("third-party ancestries remain visible as unresolved when not installed", () => {
  const entry = {
    kind: "ancestry",
    packType: "ancestry",
    name: "Battlezoo Dragon",
    slug: "battlezoo-dragon",
  };
  const [matched] = matchEntries([entry], []);
  assert.equal(matched.match, null);
  assert.equal(matched.via, "miss");
  assert.deepEqual(missReport([matched]), ["ancestry: Battlezoo Dragon"]);
});
