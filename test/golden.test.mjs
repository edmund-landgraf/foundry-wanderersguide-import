import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { PCS, PENDING_GOLDEN_IDS, goldenFor, goldenUrl } from "./golden/lib.mjs";

for (const id of PCS) {
  test(`golden: PC ${id} plan, match, preview, diff and parity unchanged`, () => {
    const want = JSON.parse(readFileSync(goldenUrl(id)));
    assert.deepEqual(JSON.parse(JSON.stringify(goldenFor(id))), want);
  });
}

for (const id of PENDING_GOLDEN_IDS) {
  const foundryUrl = new URL(`./fixtures/pcs/${id}.foundry.json`, import.meta.url);
  if (existsSync(foundryUrl)) continue;
  test(`golden: PC ${id} waiting on live Foundry capture (issue #25)`, {
    skip: `test/fixtures/pcs/${id}.foundry.json must be captured from a PF2e world; see docs/GOLDEN_CAPTURE.md`,
  }, () => {});
}