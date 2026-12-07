import test from "node:test";
import assert from "node:assert/strict";
import { managedTree, coverageHtml, retargetTakenIds } from "../scripts/importer.js";

const M = "foundry-wanderersguide-import";
const item = (id, extra = {}) => ({ id, flags: extra.flags ?? {}, system: extra.system ?? {} });

test("retargetTakenIds mints a new id when keepId would collide and retargets links", () => {
  let n = 0;
  const randomID = () => `id${String(n++).padStart(14, "0")}`;
  const docs = [
    { _id: "bag", name: "Backpack", system: {}, flags: { pf2e: { itemGrants: { rope: { id: "rope" } } } } },
    { _id: "free", name: "New", system: {} },
    { _id: "rope", name: "Rope", system: { containerId: "bag" }, flags: { pf2e: { grantedBy: { id: "bag" } } } },
    { name: "Shield", system: { location: { value: "entry" } }, flags: { pf2e: { rulesSelections: { choice: "entry" } } } },
    { _id: "entry", name: "Arcane", type: "spellcastingEntry", system: { rules: [{ key: "ChoiceSet", selection: "entry" }] } },
  ];
  const map = retargetTakenIds(docs, ["bag", "entry"], randomID);
  assert.equal(randomID().length, 16);
  assert.equal(docs[0]._id, "id00000000000000");
  assert.equal(docs[1]._id, "free");
  assert.equal(docs[2]._id, "rope");
  assert.equal(docs[2].system.containerId, "id00000000000000");
  assert.equal(docs[2].flags.pf2e.grantedBy.id, "id00000000000000");
  assert.equal(docs[0].flags.pf2e.itemGrants.rope.id, "rope");
  assert.equal(docs[4]._id, "id00000000000001");
  assert.equal(docs[3].system.location.value, "id00000000000001");
  assert.equal(docs[3].flags.pf2e.rulesSelections.choice, "id00000000000001");
  assert.equal(docs[4].system.rules[0].selection, "id00000000000001");
  assert.deepEqual([...map.entries()], [["bag", "id00000000000000"], ["entry", "id00000000000001"]]);
});

test("retargetTakenIds changes only the later copy when one batch repeats an id", () => {
  const docs = [
    { _id: "same", name: "First", flags: { pf2e: { itemGrants: { child: { id: "same" } } } } },
    { _id: "same", name: "Second", system: { containerId: "same" }, flags: { pf2e: { grantedBy: { id: "same" } } } },
  ];
  const map = retargetTakenIds(docs, [], () => "0123456789abcdef");
  assert.equal(docs[0]._id, "same");
  assert.equal(docs[0].flags.pf2e.itemGrants.child.id, "same");
  assert.equal(docs[1]._id, "0123456789abcdef");
  assert.equal(docs[1].system.containerId, "same");
  assert.equal(docs[1].flags.pf2e.grantedBy.id, "same");
  assert.equal(map.size, 0);
});

test("managedTree: module items plus everything granted from them, nothing else", () => {
  const items = [
    item("cls", { flags: { [M]: { kind: "class" }, pf2e: { itemGrants: { x: { id: "viaParent" } } } } }),
    item("feat", { flags: { pf2e: { grantedBy: { id: "cls" } } } }),
    item("sub", { flags: { pf2e: { grantedBy: { id: "feat" } } } }),
    item("loc", { system: { location: "cls" } }),
    item("viaParent"),
    item("userAdded"),
    item("userChild", { flags: { pf2e: { grantedBy: { id: "userAdded" } } } }),
  ];
  assert.deepEqual([...managedTree(items)].sort(), ["cls", "feat", "loc", "sub", "viaParent"]);
});
import { APPLY_KIND_ORDER, applyKeyAbilityData, coverFeatureGaps, explicitGrants, sameThing, duplicateItemDiagnostics, focusResourcePatch, domainPromptWithoutDeity, emptyChoicePrompt, deityPromptChoice, allChoiceHints, uniqueChoice, dependencyOrder, dependsOnActor, ruleDependsOnActor, stampGrantPreselect, reconcileRuntimeGrants, exactSlugGrant, grantFixedChoice, forcedFields } from "../scripts/importer.js";
test("dedupe: only explicit grants from this run's items, same compendium source", () => {
  const it = (id, type, name, src, extra = {}) => ({ id, type, name, _stats: { compendiumSource: src }, flags: extra.flags ?? {}, system: extra.system ?? {} });
  const items = [
    it("cls", "class", "Druid", "C:druid"),
    it("sbFeature", "feat", "Shield Block", "C:classfeatures.shieldBlock", { system: { location: "cls" }, flags: { pf2e: { itemGrants: { shieldBlock: { id: "sbFeat" } } } } }),
    it("sbFeat", "feat", "Shield Block", "C:feats.shieldBlock", { flags: { pf2e: { grantedBy: { id: "sbFeature" } } } }),
    it("ww", "feat", "Web Weaver", "C:feats.webWeaver", { flags: { pf2e: { itemGrants: { specialtyCrafting: { id: "scW" } } } } }),
    it("scW", "feat", "Specialty Crafting (Weaving)", "C:feats.specialtyCrafting", { flags: { pf2e: { grantedBy: { id: "ww" } } } }),
    it("oldGrant", "feat", "Toughness", "C:feats.toughness", { flags: { pf2e: { grantedBy: { id: "oldParent" } } } }),
    it("oldParent", "feat", "Old", "C:old"),
    it("userFeat", "feat", "Fleet", "C:feats.fleet"),
  ];
  const g = explicitGrants(items, new Set(["oldParent", "oldGrant"]));
  assert.deepEqual(g.map((x) => `${x.item.id}<-${x.parent.id}`).sort(), ["sbFeat<-sbFeature", "sbFeature<-cls", "scW<-ww"]);
  const e = (name, uuid, kind = "feat") => ({ kind, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), match: uuid ? { uuid, type: "feat" } : null });
  const hit = (entry) => g.find(({ item }) => sameThing(entry, item))?.item.id ?? null;
  assert.equal(hit(e("Shield Block", "C:feats.shieldBlock")), "sbFeat", "WG Shield Block = PF2e-granted Shield Block feat");
  assert.equal(hit(e("Specialty Crafting", "C:feats.specialtyCrafting")), "scW", "WG Specialty Crafting = Web Weaver's grant");
  assert.equal(hit(e("Toughness", "C:feats.toughness")), null, "grant from an old (non-run) parent does not count");
  assert.equal(hit(e("Fleet", "C:feats.fleet")), null, "an ungranted item never dedupes");
  assert.equal(hit(e("Shield", null)), null, "no prefix matching");
});

test("runtime grants reconcile only unique evidence-backed aliases", () => {
  const entries = [
    { kind: "feat", name: "Flurry Edge", slug: "flurry-edge", unresolved: "no match" },
    { kind: "feat", name: "Precision Edge", slug: "precision-edge", unresolved: "no match" },
  ];
  const grants = [
    { item: { id: "flurry", name: "Flurry" }, parent: { name: "Hunter's Edge" } },
    { item: { id: "precision", name: "Precision" }, parent: { name: "Hunter's Edge" } },
  ];
  const unresolved = entries.map((e) => ({ owner: `${e.kind}: ${e.name}` }));
  const fixtureCatalog = JSON.parse(rf(new URL("./fixtures/match-catalog.min.json", import.meta.url)));
  const bare = entries.map((x) => ({ ...x }));
  reconcileRuntimeGrants(bare, grants);
  assert.equal(bare[0].unresolved, "no match", "no hard-coded aliases without the catalog");
  reconcileRuntimeGrants(entries, grants, unresolved, fixtureCatalog);
  assert.equal(entries[0].coveredBy, "Flurry");
  assert.equal(entries[0].grantedBy, "Hunter's Edge");
  assert.equal(entries[1].coveredBy, "Precision");
  assert.equal(unresolved.length, 0);

  const ambiguous = [{ kind: "feat", name: "Flurry Edge", slug: "flurry-edge", unresolved: "no match" }];
  reconcileRuntimeGrants(ambiguous, [
    ...grants,
    { item: { id: "flurry2", name: "Flurry" }, parent: { name: "Other" } },
  ], null, fixtureCatalog);
  assert.equal(ambiguous[0].unresolved, "no match", "ambiguous grants remain unresolved");
});

test("a Way-granted action covers the WG class feat of the same name", () => {
  const grants = [
    { item: { id: "a1", type: "action", name: "Covered Reload", system: { slug: "covered-reload" } }, parent: { name: "Way of the Sniper" } },
    { item: { id: "a2", type: "action", name: "One Shot, One Kill" }, parent: { name: "Way of the Sniper" } },
    { item: { id: "a3", type: "action", name: "Into the Fray" }, parent: { name: "Way of the Drifter" } },
  ];
  const covered = [{ kind: "feat", name: "Covered Reload", slug: "covered-reload", unresolved: "no unambiguous PF2e compendium match; left unresolved (no homebrew copy created)" }];
  reconcileRuntimeGrants(covered, grants, [{ owner: "feat: Covered Reload" }]);
  assert.equal(covered[0].coveredBy, "Covered Reload");
  assert.equal(covered[0].grantedBy, "Way of the Sniper");
  assert.equal(covered[0].unresolved, undefined);
  const fray = { kind: "feat", name: "Into the Fray", slug: "into-the-fray", match: { uuid: "Compendium.pf2e.feats-srd.Item.QcyaUiea6fp8c17U", type: "feat" } };
  assert.equal(exactSlugGrant(fray, grants).item.id, "a3");
  assert.equal(exactSlugGrant(fray, [...grants, { item: { id: "a4", type: "feat", name: "Into the Fray" }, parent: { name: "Other" } }]), null);
});

test("an unanswered dragon choice is not a PF2e fixed choice", () => {
  assert.equal(grantFixedChoice(["Diabolic"], [], "Dragon Instinct"), false);
  assert.equal(grantFixedChoice(["Diabolic"], [{ dragonType: "diabolic" }], "Dragon Instinct"), false);
  assert.equal(grantFixedChoice(["Diabolic"], ["adamantine"], "Dragon Instinct"), true);
  assert.equal(grantFixedChoice(["Woodworking"], ["weaving"], "Specialty Crafting"), true);
});

test("any empty choice prompt is closed, including ones that are not domain prompts", () => {
  assert.equal(emptyChoicePrompt({ title: "Cultural Adaptability", choices: [] }), true);
  assert.equal(emptyChoicePrompt({ title: "Doctrine", choices: [{ label: "Cloistered Cleric" }] }), false);
  assert.equal(domainPromptWithoutDeity({ title: "Cultural Adaptability", choices: [] }), false);
});

test("a fixed instinct answer is copied onto the selection grant and an actor-dependent choice is left empty", () => {
  const rules = [
    { key: "ChoiceSet", flag: "instinct", selection: "Compendium.pf2e.classfeatures.Item.GiantInstinct", choices: { filter: ["item:tag:barbarian-instinct"] } },
    { key: "GrantItem", uuid: "{item|flags.system.rulesSelections.instinct}" },
    { key: "ChoiceSet", flag: "weapon", selection: "longsword", choices: { ownedItems: true } },
    { key: "GrantItem", uuid: "{item|flags.system.rulesSelections.weapon}" },
  ];
  stampGrantPreselect(rules);
  assert.equal(rules[1].preselectChoices.instinct, "Compendium.pf2e.classfeatures.Item.GiantInstinct");
  assert.equal(rules[3].preselectChoices, undefined);
  assert.equal(ruleDependsOnActor(rules[0]), false);
  assert.equal(ruleDependsOnActor(rules[2]), true);
});

test("dependency order puts static GrantItem parents first", () => {
  const parent = { name: "Parent", match: { uuid: "P" }, data: { system: { rules: [] } } };
  const child = { name: "Child", match: { uuid: "C" }, data: { system: { rules: [{ key: "GrantItem", uuid: "P" }] } } };
  assert.deepEqual(dependencyOrder([child, parent]), [parent, child]);
  assert.equal(dependsOnActor({ data: { system: { rules: [{ key: "ChoiceSet", choices: { ownedItems: true } }] } } }), true);
});

test("duplicate diagnostics distinguish a PF2e grant pair from an unexplained duplicate", () => {
  const pair = [
    { id: "feature", type: "feat", name: "Shield Block", system: {}, flags: {} },
    { id: "granted", type: "feat", name: "Shield Block", system: {}, flags: { pf2e: { grantedBy: { id: "feature" } } } },
  ];
  const unexplained = [
    { id: "a", type: "feat", name: "Shield Block", system: {}, flags: {} },
    { id: "b", type: "feat", name: "Shield Block", system: {}, flags: {} },
  ];
  assert.equal(duplicateItemDiagnostics(pair)[0].expectedGrantPair, true);
  assert.equal(duplicateItemDiagnostics(unexplained)[0].expectedGrantPair, false);

  const differentlyNamedGrant = [
    { id: "animist-feature", type: "feat", name: "Animist Apparition", system: {}, flags: { pf2e: { itemGrants: { tangleVine: { id: "tangle-vine-action" } } } } },
    { id: "tangle-vine-direct", type: "feat", name: "Tangle Vine", system: {}, flags: {} },
    { id: "tangle-vine-action", type: "feat", name: "Tangle Vine", system: {}, flags: { pf2e: { grantedBy: { id: "animist-feature" } } } },
  ];
  assert.equal(duplicateItemDiagnostics(differentlyNamedGrant)[0].expectedGrantPair, false);
  const bothGranted = [
    differentlyNamedGrant[0],
    differentlyNamedGrant[2],
    { ...differentlyNamedGrant[2], id: "tangle-vine-action-2" },
  ];
  assert.equal(duplicateItemDiagnostics(bothGranted)[0].expectedGrantPair, true);
  const spells = [1, 2, 3].map((n) => ({ id: `spell-${n}`, type: "spell", name: "Force Barrage", system: { slug: "force-barrage", location: "entry" }, flags: {} }));
  assert.equal(duplicateItemDiagnostics(spells)[0].expectedGrantPair, false);
  const oneGrant = [
    { id: "entry", type: "spellcastingEntry", name: "Wizard", system: {}, flags: {} },
    { id: "s1", type: "spell", name: "Force Barrage", system: { slug: "force-barrage" }, flags: { pf2e: { grantedBy: { id: "entry" } } } },
    { id: "s2", type: "spell", name: "Force Barrage", system: { slug: "force-barrage", location: "entry" }, flags: {} },
    { id: "s3", type: "spell", name: "Force Barrage", system: { slug: "force-barrage", location: "entry" }, flags: {} },
  ];
  assert.equal(duplicateItemDiagnostics(oneGrant)[0].expectedGrantPair, false);
});

test("import sets the prototype token name with the actor name", () => {
  const fields = forcedFields({ name: "Kota", imageUrl: null, level: 2, languages: [], attributes: {}, coins: {}, heroPoints: 0 }, "https://example.test", null, false);
  assert.equal(fields.name, "Kota");
  assert.equal(fields["prototypeToken.name"], "Kota");
});

test("extensionless portrait is stored locally instead of the remote URL", async () => {
  const { FALLBACK_IMG } = await import("../scripts/mapping.js");
  const { extensionFromImageBytes } = await import("../scripts/importer.js");
  const google = "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcSF83PKwdhBSFmn8y2vGQJ6YLluVW41Cv5jzlLSD-jdkg&s=10";
  const bare = forcedFields({ name: "Kota", imageUrl: google, level: 1, languages: [], attributes: {}, coins: {}, heroPoints: 0 }, "https://example.test", null, false);
  assert.equal(bare.img, FALLBACK_IMG);
  assert.equal(bare["prototypeToken.texture.src"], FALLBACK_IMG);
  const cached = forcedFields({ name: "Kota", imageUrl: google, localImage: "wg-avatars/81.jpg", level: 1, languages: [], attributes: {}, coins: {}, heroPoints: 0 }, "https://example.test", null, false);
  assert.equal(cached.img, "wg-avatars/81.jpg");
  assert.equal(cached["prototypeToken.texture.src"], "wg-avatars/81.jpg");
  const direct = forcedFields({ name: "Kota", imageUrl: "https://h/portraits/a.png", level: 1, languages: [], attributes: {}, coins: {}, heroPoints: 0 }, "https://example.test", null, false);
  assert.equal(direct.img, "https://h/portraits/a.png");
  assert.equal(extensionFromImageBytes(new Uint8Array([0xff, 0xd8, 0xff]), ""), "jpg");
  assert.equal(extensionFromImageBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "application/octet-stream"), "png");
  assert.equal(extensionFromImageBytes(new Uint8Array([1, 2, 3]), "image/webp"), "webp");
});

test("Exemplar inventory is scheduled before class grants", () => {
  const classAt = APPLY_KIND_ORDER.indexOf("class");
  const equipmentAt = APPLY_KIND_ORDER.indexOf("equipment");
  const deityAt = APPLY_KIND_ORDER.indexOf("deity");
  assert.ok(equipmentAt >= 0 && equipmentAt < classAt, "equipment still precedes class so ikon ChoiceSets can see gear");
  assert.ok(deityAt > classAt, "deity follows class so Deity (Cleric) can record its ChoiceSet (#143)");
});

test("WG key ability populates the PF2e class-item selection", () => {
  const data = { system: { keyAbility: { value: [], selected: null } } };
  applyKeyAbilityData({ kind: "class", keyAbility: "cha" }, data);
  assert.deepEqual(data.system.keyAbility, { value: [], selected: "cha" });
  applyKeyAbilityData({ kind: "feat", keyAbility: "str" }, data);
  assert.equal(data.system.keyAbility.selected, "cha");
});

test("Cleric feature gaps are covered by PF2e grants", () => {
  const entries = [
    { name: "Divine Font (Healing)", match: { uuid: "Compendium.pf2e.classfeatures.Item.font" } },
    { name: "Domain Initiate (Luck)", match: { uuid: "Compendium.pf2e.classfeatures.Item.domain" } },
    { name: "Healing Font", match: null },
    { name: "Domains", match: null },
  ];
  coverFeatureGaps(entries, null, []);
  assert.equal(entries[2].coveredBy, "Divine Font (Healing)");
  assert.equal(entries[3].coveredBy, "Domain Initiate (Luck)");
});

test("Spark Transcendence is covered by Divine Spark and Ikons without a homebrew copy", () => {
  const entries = [
    { name: "Divine Spark and Ikons", match: { uuid: "Compendium.pf2e.classfeatures.Item.divine" } },
    { name: "Spark Transcendence", match: null },
  ];
  coverFeatureGaps(entries);
  assert.equal(entries[1].coveredBy, "Divine Spark and Ikons");
  assert.equal(entries[1].unresolved, undefined);

  const missing = [{ name: "Spark Transcendence", match: null }];
  coverFeatureGaps(missing);
  assert.match(missing[0].unresolved, /^PF2e gap:/);
});

test("focus resources initialize even when the export has no max HP", () => {
  assert.deepEqual(focusResourcePatch({ focusMax: 1 }, undefined, false), {
    "system.resources.focus.max": 1,
    "system.resources.focus.value": 1,
  });
  assert.deepEqual(focusResourcePatch({ focusMax: 1 }, { focus: { value: 2 } }, true), {
    "system.resources.focus.max": 1,
    "system.resources.focus.value": 1,
  });
  assert.equal(focusResourcePatch({ maxHp: 20 }, undefined, false), null);
});

test("a beliefs deity answers the cleric deity prompt when exactly one option matches", () => {
  const choices = [{ label: "Aakriti" }, { label: "Sarenrae" }, { label: "Abadar" }];
  assert.equal(deityPromptChoice({ title: "Deity (Cleric)", item: { name: "Deity (Cleric)" }, choices }, "Sarenrae"), 1);
  assert.equal(deityPromptChoice({ title: "Deity (Cleric)", choices }, ""), null);
  assert.equal(deityPromptChoice({ title: "Doctrine", choices }, "Sarenrae"), null);
  assert.equal(deityPromptChoice({ title: "Deity (Cleric)", choices: [{ label: "Sarenrae" }, { label: "Sarenrae" }] }, "Sarenrae"), null);
});

test("a different WG deity answers the Cleric deity prompt", () => {
  const choices = [{ label: "Desna" }, { label: "Abadar" }, { label: "Sarenrae" }];
  assert.equal(deityPromptChoice({ title: "Deity (Cleric)", choices }, "Desna"), 0);
});

test("domain prompts with no deity are closed instead of waited on", () => {
  assert.equal(domainPromptWithoutDeity({ title: "Domain Initiate", choices: [], item: { name: "Domain Initiate" } }), true);
  assert.equal(domainPromptWithoutDeity({ title: "Domain Focus", choices: [] }), true);
  assert.equal(domainPromptWithoutDeity({ title: "Doctrine", choices: [{ label: "Cloistered Cleric" }] }), false);
  assert.equal(domainPromptWithoutDeity({ title: "Domain Initiate", choices: [{ label: "Healing" }] }), false);
});

test("a longer WG doctrine name matches the shorter PF2e option", () => {
  const hints = new Map([["doctrine", ["Cloistered Cleric Doctrine"]], ["domain", ["Healing"]]]);
  const labels = ["Battle Creed", "Cloistered Cleric", "Warpriest"];
  assert.equal(uniqueChoice(labels, allChoiceHints(hints)), 1);
  assert.equal(uniqueChoice(["Healing", "Fire"], ["Healing", "Fire"]), -1);
});
import { auditImportCoverage, leftoverValues, CLASS_SUPPORT_NOTE } from "../scripts/coverage.js";
import { buildPlan, sluggify } from "../scripts/mapping.js";
import { readFileSync as rf } from "node:fs";
test("coverage ledger: every source path once, built from plan actions, classes experimental", () => {
  const exp = JSON.parse(rf(new URL("./fixtures/pcs/64.json", import.meta.url)));
  const plan = buildPlan(exp);
  assert.ok(plan.entries.every((e) => typeof e.sourcePath === "string"), "every plan entry cites its source path");
  const entries = plan.entries.map((e) => ({ ...e, match: { uuid: "U" }, outcome: e.name === "Specialty Crafting" ? "granted" : "created", grantedBy: "Web Weaver" }));
  const sc = entries.find((e) => e.name === "Specialty Crafting");
  const led = auditImportCoverage(exp, { ...plan, entries }, { applied: true, slug: sluggify });
  const paths = led.rows.map((r) => r.path);
  assert.equal(new Set(paths).size, paths.length, "no path counted twice");
  assert.ok(led.rows.every((r) => r.reason), "every status has a reason");
  assert.deepEqual(led.rows.find((r) => r.path === sc.sourcePath), { path: sc.sourcePath, status: "included", reason: "granted by PF2e via Web Weaver" });
  assert.equal(led.classSupport, CLASS_SUPPORT_NOTE);
  assert.match(CLASS_SUPPORT_NOTE, /experimental for every class/);
  // An entry that was planned but never applied is reported as dropped, not silently mapped.
  const lost = auditImportCoverage(exp, { ...plan, entries: entries.map((e) => (e === sc ? { ...e, outcome: undefined } : e)) }, { applied: true, slug: sluggify });
  assert.equal(lost.rows.find((r) => r.path === sc.sourcePath).status, "dropped");
  const left = leftoverValues(exp, led);
  assert.ok(Object.keys(left).length === led.counts["leftover-preserved"]);
  assert.equal(left["character.notes"], exp.character.notes);
});

test("coverage HTML keeps ledger paths and reasons visible", () => {
  const html = coverageHtml({
    counts: { mapped: 0, included: 0, unresolved: 1, "leftover-preserved": 1, dropped: 1 },
    rows: [
      { path: "content.foo", status: "unresolved", reason: "review manually" },
      { path: "content.bar", status: "leftover-preserved", reason: "kept in flags.wgLeftovers" },
      { path: "content.baz", status: "dropped", reason: "derived by PF2e" },
    ],
  });
  assert.match(html, /content\.foo: review manually/);
  assert.match(html, /content\.bar: kept in flags\.wgLeftovers/);
  assert.match(html, /content\.baz: derived by PF2e/);
  assert.doesNotMatch(html, /<code>/);
});
