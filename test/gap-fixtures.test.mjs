import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPlan, matchEntries } from "../scripts/mapping.js";
import { auditImportCoverage } from "../scripts/coverage.js";
import { EXPECTED_CLASS_BY_ID, LEGACY_EXPORT_IDS, PENDING_EXPORT_IDS } from "./fixtures/pcs/manifest.mjs";

const fixtureDir = new URL("./fixtures/pcs/", import.meta.url);

function listExportFixtures() {
  return readdirSync(fixtureDir)
    .filter((name) => /^\d+\.json$/.test(name))
    .map((name) => Number(name.replace(".json", "")))
    .sort((a, b) => a - b);
}

function load(id) {
  return JSON.parse(readFileSync(new URL(`${id}.json`, fixtureDir), "utf8"));
}

function assertPlanContract(id, exp) {
  const className = exp.character?.details?.class?.name;
  const expected = EXPECTED_CLASS_BY_ID[id];
  if (expected) assert.equal(className, expected, `PC ${id} class name`);
  const plan = buildPlan(exp);
  assert.ok(plan.entries.length > 0, `PC ${id} should produce import entries`);
  const matched = matchEntries(plan.entries, []);
  const ledger = auditImportCoverage(exp, { ...plan, entries: matched });
  assert.ok(ledger.rows.length > 0, `PC ${id} should produce coverage rows`);
  assert.equal(
    ledger.rows.length,
    Object.values(ledger.counts).reduce((sum, count) => sum + count, 0),
    `PC ${id} coverage counts must account for every row`,
  );
  assert.ok(
    ledger.rows.every((row) => ["mapped", "included", "unresolved", "leftover-preserved", "dropped"].includes(row.status)),
    `PC ${id} contains an unclassified coverage row`,
  );
  assert.ok(exp.character?.user_id == null, `PC ${id} must not contain user_id`);
  const needsSanitizedNote = !LEGACY_EXPORT_IDS.includes(id);
  if (needsSanitizedNote) assert.equal(exp._sanitized?.length > 0, true, `PC ${id} should include _sanitized metadata`);
}

test("gap fixtures: every sanitized export produces a reportable plan", () => {
  const ids = listExportFixtures();
  assert.ok(ids.length >= 30, `expected at least 30 PC exports, got ${ids.length}`);
  for (const id of ids) assertPlanContract(id, load(id));
});

for (const id of PENDING_EXPORT_IDS) {
  test(
    `gap fixture ${id}: export pending (add test/fixtures/pcs/${id}.json)`,
    { skip: `WG character ${id} not ingested yet` },
    () => {},
  );
}