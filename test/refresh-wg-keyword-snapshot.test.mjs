import { test } from "node:test";
import assert from "node:assert/strict";
import { contentFingerprint, diffSnapshots } from "../db/tools/refresh-wg-keyword-snapshot.mjs";

test("fingerprint ignores search_tsv and key order", () => {
  const a = contentFingerprint({ name: "Dagger", level: 0, search_tsv: "old" });
  const b = contentFingerprint({ level: 0, name: "Dagger", search_tsv: "new" });
  assert.equal(a, b);
});

test("diff reports added, changed, and removed snapshot rows", () => {
  const current = [
    { sourceTable: "item", wgId: 1, wgName: "Dagger", updatedAt: "2026-10-01", fingerprint: "a" },
    { sourceTable: "item", wgId: 2, wgName: "Shield", updatedAt: "2026-10-01", fingerprint: "b" },
    { sourceTable: "spell", wgId: 9, wgName: "Gone", updatedAt: "2026-10-01", fingerprint: "c" },
  ];
  const live = [
    { sourceTable: "item", wgId: 1, wgName: "Dagger", updatedAt: "2026-10-01", fingerprint: "a" },
    { sourceTable: "item", wgId: 2, wgName: "Steel Shield", updatedAt: "2026-12-01", fingerprint: "d" },
    { sourceTable: "item", wgId: 3, wgName: "New Blade", updatedAt: "2026-12-18", fingerprint: "e" },
  ];
  const diff = diffSnapshots(current, live);
  assert.deepEqual(diff.added.map((row) => row.wgId), [3]);
  assert.deepEqual(diff.changed.map((row) => row.wgId), [2]);
  assert.deepEqual(diff.removed.map((row) => row.wgId), [9]);
});
