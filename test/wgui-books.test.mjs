import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COMMON_CORE_SOURCE_ID,
  DEFAULT_API_BOOKS,
  booksForAncestryLookup,
  enabledBookIds,
  missingAncestryWarnings,
} from "../scripts/wgui-books.js";
import { buildPlan } from "../scripts/mapping.js";

test("API default books omit Common Core, and ancestry lookup adds it", () => {
  assert.deepEqual([...DEFAULT_API_BOOKS], [1, 8, 7]);
  assert.equal(DEFAULT_API_BOOKS.includes(COMMON_CORE_SOURCE_ID), false);
  assert.deepEqual(booksForAncestryLookup(DEFAULT_API_BOOKS), [3, 1, 8, 7]);
  assert.deepEqual(booksForAncestryLookup([1, 8, 7, 3]), [3, 1, 8, 7]);
  assert.deepEqual(booksForAncestryLookup([]), [3]);
});

test("issue 166: API-created books [1, 8, 7] with no ancestry warn about Common Core", () => {
  const character = {
    id: 168,
    name: "Witch Familiar Import Test",
    details: {},
    content_sources: { enabled: [1, 8, 7] },
  };
  assert.deepEqual(enabledBookIds(character), [1, 8, 7]);
  const [warning] = missingAncestryWarnings(character);
  assert.match(warning, /no ancestry/);
  assert.match(warning, /Common Core \(content source 3\)/);
  const plan = buildPlan({ version: 4, character, content: {} });
  assert.equal(plan.entries.some((entry) => entry.kind === "ancestry"), false);
  assert.deepEqual(plan.bookWarnings, missingAncestryWarnings(character));
});

test("a stored Common Core ancestry still plans when enabled books omit source 3", () => {
  const exp = JSON.parse(readFileSync(new URL("./fixtures/pcs/91.json", import.meta.url)));
  assert.deepEqual(exp.character.content_sources.enabled, [1, 8, 7]);
  assert.equal(exp.character.details.ancestry.name, "Gnome");
  const plan = buildPlan(exp);
  assert.equal(plan.entries.find((entry) => entry.kind === "ancestry")?.name, "Gnome");
  assert.equal(plan.bookWarnings, undefined);
  assert.deepEqual(missingAncestryWarnings(exp.character), []);
});

test("missing ancestry without a books list still reports the missing ancestry", () => {
  const warnings = missingAncestryWarnings({ details: {} });
  assert.deepEqual(warnings, ["This Wanderer's Guide character has no ancestry."]);
});
