import test from "node:test";
import assert from "node:assert/strict";
import { downtimePlanEntries, matchEntries, missReport, sluggify } from "../scripts/mapping.js";
import { APPLY_KIND_ORDER, existingDowntimeKeep, downtimeReviewHtml } from "../scripts/importer.js";
import { KIND_TYPES, typesForKind } from "../scripts/item-types.js";
import { findDowntimeActivities, DOWNTIME_TRAIT_ID } from "../scripts/api.js";

const catalog = [
  { id: 19617, name: "Craft", type: "action", traits: [1466, 1433, 1438] },
  { id: 19631, name: "Earn Income", type: "action", traits: [1466, 1438] },
  { id: 1, name: "Seek", type: "action", traits: [1465] },
  { id: 34636, name: "Program (Playtest)", type: "action", traits: [1466, 1433] },
];

test("downtime catalog plans Craft and Earn Income and omits a non-downtime action", () => {
  const entries = downtimePlanEntries(catalog);
  assert.deepEqual(entries.map((e) => e.name), ["Craft", "Earn Income", "Program (Playtest)"]);
  assert.ok(entries.every((e) => e.kind === "downtime-activity" && e.packType === "downtime-activity"));
  assert.equal(entries.find((e) => e.name === "Craft").wgContentId, 19617);
});

test("downtime activities match PF2e actions by slug and leave Program (Playtest) unresolved", () => {
  const index = [
    { type: "action", slug: "craft", name: "Craft", uuid: "Compendium.pf2e.actionspf2e.Item.rmwa3OyhTZ2i2AHl" },
    { type: "action", slug: "earn-income", name: "Earn Income", uuid: "Compendium.pf2e.actionspf2e.Item.QyzlsLrqM0EEwd7j" },
    { type: "feat", slug: "craft", name: "Craft", uuid: "Compendium.pf2e.feats-srd.Item.not-an-action" },
  ];
  const matched = matchEntries(downtimePlanEntries(catalog), index);
  const craft = matched.find((e) => e.name === "Craft");
  const earn = matched.find((e) => e.name === "Earn Income");
  const program = matched.find((e) => e.name === "Program (Playtest)");
  assert.equal(craft.via, "slug");
  assert.equal(craft.match.uuid, "Compendium.pf2e.actionspf2e.Item.rmwa3OyhTZ2i2AHl");
  assert.equal(earn.match.uuid, "Compendium.pf2e.actionspf2e.Item.QyzlsLrqM0EEwd7j");
  assert.equal(program.match, null);
  program.unresolved = "no unambiguous PF2e action match; left unresolved (no homebrew copy created)";
  assert.deepEqual(missReport(matched), []);
});

test("an actor that already has Craft does not keep a managed copy as a GM action", () => {
  const items = [
    { id: "gm-craft", type: "action", name: "Craft", system: { slug: "craft" } },
    { id: "ours-earn", type: "action", name: "Earn Income", system: { slug: "earn-income" }, flags: { "foundry-wanderersguide-import": { kind: "downtime-activity" } } },
  ];
  const managed = new Set(["ours-earn"]);
  assert.equal(existingDowntimeKeep(items, { slug: "craft" }, managed)?.id, "gm-craft");
  assert.equal(existingDowntimeKeep(items, { slug: "earn-income" }, managed), null);
  assert.equal(existingDowntimeKeep(items, { slug: "subsist" }, managed), null);
});

test("downtime-activity uses its own action pack type and applies after feats", () => {
  assert.deepEqual(KIND_TYPES["downtime-activity"], ["action"]);
  assert.deepEqual(typesForKind("downtime-activity"), ["action"]);
  assert.ok(APPLY_KIND_ORDER.indexOf("downtime-activity") > APPLY_KIND_ORDER.indexOf("feat"));
});

test("review lists downtime matches and unresolved Program (Playtest)", () => {
  const html = downtimeReviewHtml({
    matched: [
      { kind: "downtime-activity", name: "Craft", match: { uuid: "Compendium.pf2e.actionspf2e.Item.rmwa3OyhTZ2i2AHl" } },
      { kind: "downtime-activity", name: "Program (Playtest)", unresolved: "no unambiguous PF2e action match; left unresolved (no homebrew copy created)" },
      { kind: "feat", name: "Toughness", match: { uuid: "x" } },
    ],
  });
  assert.match(html, /Downtime activities \(2\)/);
  assert.match(html, /Craft -&gt; Compendium\.pf2e\.actionspf2e\.Item\.rmwa3OyhTZ2i2AHl/);
  assert.match(html, /Program \(Playtest\): no unambiguous PF2e action match/);
  assert.doesNotMatch(html, /Toughness/);
});

test("findDowntimeActivities asks find-ability-block for action trait 1466", async () => {
  const calls = [];
  const rows = await findDowntimeActivities({
    baseUrl: "https://example.test",
    apiKey: "a".repeat(36),
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ status: "success", data: catalog }) };
    },
  });
  assert.equal(DOWNTIME_TRAIT_ID, 1466);
  assert.equal(calls[0].url, "https://example.test/find-ability-block");
  assert.deepEqual(calls[0].body, { type: "action", traits: [1466] });
  assert.equal(rows.length, 4);
  assert.equal(sluggify("Program (Playtest)"), "program-playtest");
});
