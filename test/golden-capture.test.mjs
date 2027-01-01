import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { buildPlan, matchEntries } from "../scripts/mapping.js";
import {
  formatFoundryGolden,
  relevantIndexRows,
  stringifyFoundryGolden,
  validateFoundryGolden,
} from "../scripts/golden-capture.js";
import { CORE_PCS, PENDING_GOLDEN_IDS, PCS, goldenFor } from "./golden/lib.mjs";

const loadPc = (id, name) => JSON.parse(readFileSync(new URL(`./fixtures/pcs/${name}`, import.meta.url)));

test("relevantIndexRows keeps first-seen Compendium UUIDs from matches", () => {
  const matched = [
    { match: { type: "class", slug: "summoner", name: "Summoner", level: null, uuid: "Compendium.pf2e.classes.Item.abc" } },
    { match: null },
    { match: { type: "class", slug: "summoner", name: "Summoner", level: null, uuid: "Compendium.pf2e.classes.Item.abc" } },
    { match: { type: "spell", slug: "fear", name: "Fear", level: 1, uuid: "Compendium.pf2e.spells-srd.Item.def" } },
  ];
  assert.deepEqual(relevantIndexRows(matched), [
    { type: "class", slug: "summoner", name: "Summoner", level: null, uuid: "Compendium.pf2e.classes.Item.abc" },
    { type: "spell", slug: "fear", name: "Fear", level: 1, uuid: "Compendium.pf2e.spells-srd.Item.def" },
  ]);
});

test("validateFoundryGolden accepts the committed PC 71 capture", () => {
  const payload = loadPc(71, "71.foundry.json");
  assert.deepEqual(validateFoundryGolden(payload), []);
});

test("validateFoundryGolden rejects synthesized rows without Compendium UUIDs", () => {
  const payload = formatFoundryGolden({
    index: [{ type: "class", slug: "summoner", name: "Summoner", level: null, uuid: "fake" }],
    actor: { name: "X", level: 1, hpMax: 16, attributes: {}, languages: [], items: [] },
  });
  const errors = validateFoundryGolden(payload);
  assert.ok(errors.some((e) => e.includes("Compendium")));
});

test("format + stringify round-trip includes summarizeActor note", () => {
  const text = stringifyFoundryGolden(formatFoundryGolden({
    index: [{ type: "feat", slug: "a", name: "A", level: null, uuid: "Compendium.pf2e.feats-srd.Item.x" }],
    actor: { name: "N", level: 1, hpMax: 10, attributes: { str: 0 }, languages: ["common"], items: [] },
    foundry: "v14",
    pf2e: "8.6.1",
    capturedAt: "2026-10-27",
  }));
  assert.match(text, /summarizeActor\(\)/);
  assert.match(text, /PF2e 8\.6\.1/);
});

test("existing golden PC 71 still matches against its captured index", () => {
  const got = goldenFor(71);
  assert.equal(got.plan.wgId, 71);
  assert.ok(got.match.some((row) => row.includes("Bard")));
});

test("PCs 80 and 81 are wired as pending goldens until live captures exist", () => {
  assert.deepEqual(CORE_PCS, [63, 64, 66, 71, 72, 74, 76, 78]);
  assert.ok(PENDING_GOLDEN_IDS.includes(80) && PENDING_GOLDEN_IDS.includes(81));
  for (const id of [80, 81]) {
    assert.equal(existsSync(new URL(`./fixtures/pcs/${id}.json`, import.meta.url)), true, `${id}.json export`);
    const foundry = existsSync(new URL(`./fixtures/pcs/${id}.foundry.json`, import.meta.url));
    if (foundry) assert.ok(PCS.includes(id), `PC ${id} has a capture so it must be in PCS`);
    else assert.equal(PCS.includes(id), false);
  }
});

test("matchEntries against PC 71's captured index still hits ancestry/class", () => {
  const exp = loadPc(71, "71.json");
  const { index } = loadPc(71, "71.foundry.json");
  const matched = matchEntries(buildPlan(exp).entries, index);
  const ancestry = matched.find((m) => m.kind === "ancestry");
  const klass = matched.find((m) => m.kind === "class");
  assert.ok(ancestry.match?.uuid?.startsWith("Compendium."));
  assert.ok(klass.match?.uuid?.startsWith("Compendium."));
});
