import test from "node:test";
import assert from "node:assert/strict";
import { waitForOpenChoicePrompts } from "../scripts/importer.js";
import { familiarAbilityMinimum, familiarAbilitiesSatisfied } from "../scripts/mapping.js";

test("familiarAbilityMinimum expects two abilities for a witch Familiar feature", () => {
  assert.equal(familiarAbilityMinimum({ source: "Familiar", abilities: [] }), 2);
  assert.equal(familiarAbilityMinimum({ source: "Leshy Familiar", abilities: [] }), 1);
  assert.equal(familiarAbilityMinimum({ source: "Familiar", abilities: ["Flier"] }), 0);
});

test("familiarAbilitiesSatisfied counts action items on the familiar actor", () => {
  const spec = { source: "Familiar", abilities: [] };
  assert.equal(familiarAbilitiesSatisfied(spec, { items: [{ type: "action" }] }), false);
  assert.equal(familiarAbilitiesSatisfied(spec, { items: [{ type: "action" }, { type: "action" }] }), true);
});

test("waitForOpenChoicePrompts returns immediately when no prompts are open", async () => {
  const prev = globalThis.foundry;
  globalThis.foundry = { applications: { instances: new Map() } };
  try {
    await waitForOpenChoicePrompts({ pollMs: 5 });
  } finally {
    globalThis.foundry = prev;
  }
});

test("waitForOpenChoicePrompts waits until choice dialogs close", async () => {
  const prev = globalThis.foundry;
  const app = { rendered: true, title: "Pick one", choices: [{ label: "A", value: "a" }] };
  globalThis.foundry = { applications: { instances: new Map([["a", app]]) } };
  setTimeout(() => { app.rendered = false; }, 40);
  try {
    await waitForOpenChoicePrompts({ pollMs: 10, timeoutMs: 2000 });
  } finally {
    globalThis.foundry = prev;
  }
});