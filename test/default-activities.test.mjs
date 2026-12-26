import test from "node:test";
import assert from "node:assert/strict";
import { WG_DEFAULT_EXPLORATION_ACTIVITIES, appendDefaultExplorationActivities } from "../scripts/default-activities.js";

test("appends the Wanderer's Guide Exploration defaults", () => {
  const plan = { entries: [{ kind: "feat", name: "Scout" }] };
  appendDefaultExplorationActivities(plan);
  const names = plan.entries.filter((entry) => entry.defaultActivity === "exploration").map((entry) => entry.name);
  assert.deepEqual(names, WG_DEFAULT_EXPLORATION_ACTIVITIES.filter((name) => name !== "Scout"));
  assert.equal(plan.entries.filter((entry) => entry.name === "Scout").length, 1);
});

test("uses Exploration-traited WGI ability blocks when the export carries the catalog", () => {
  const plan = { entries: [] };
  appendDefaultExplorationActivities(plan, { content: { traits: [{ id: 1457, name: "Exploration" }], abilityBlocks: [
    { type: "action", name: "WGI Scout", trait_ids: [1457] },
    { type: "action", name: "Basic Strike", trait_ids: [] },
  ] } });
  assert.deepEqual(plan.entries.map((entry) => entry.name), ["WGI Scout"]);
  assert.equal(plan.entries[0].defaultActivity, "exploration");
});
