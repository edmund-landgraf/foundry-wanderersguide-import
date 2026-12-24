import { test } from "node:test";
import assert from "node:assert/strict";
import { classArchetypeCandidates } from "../db/tools/match-wg-class-archetypes.mjs";

test("class archetype candidates keep the WG name, class suffix, and Way of the form", () => {
  assert.deepEqual(classArchetypeCandidates("Palatine Detective"), [
    { rule: "exact", candidate: "Palatine Detective" },
    { rule: "way-of", candidate: "Way of the Palatine Detective" },
  ]);
  assert.deepEqual(classArchetypeCandidates("Flexible Spellcaster - Wizard"), [
    { rule: "exact", candidate: "Flexible Spellcaster - Wizard" },
    { rule: "class-suffix", candidate: "Flexible Spellcaster" },
    { rule: "way-of", candidate: "Way of the Flexible Spellcaster - Wizard" },
  ]);
  assert.deepEqual(classArchetypeCandidates("Spellshot"), [
    { rule: "exact", candidate: "Spellshot" },
    { rule: "way-of", candidate: "Way of the Spellshot" },
  ]);
});
