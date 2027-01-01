#!/usr/bin/env node
// Copy a live Foundry capture into test/fixtures/pcs/<id>.foundry.json, then optionally
// include the PC in the golden set and regenerate snapshots.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateFoundryGolden, stringifyFoundryGolden } from "../../scripts/golden-capture.js";

const root = resolve(fileURLToPath(import.meta.url), "../../..");
const fixtureDir = resolve(root, "test/fixtures/pcs");
const libPath = resolve(root, "test/golden/lib.mjs");

function parseArgs(argv) {
  const files = [];
  let update = false;
  let idOverride = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--update") update = true;
    else if (a === "--id") idOverride = Number(argv[++i]);
    else if (a.startsWith("-")) throw new Error(`Unknown flag ${a}`);
    else files.push(a);
  }
  if (!files.length) {
    throw new Error("Usage: node test/tools/ingest-foundry-golden.mjs [--update] [--id N] <capture.json> ...");
  }
  return { files, update, idOverride };
}

function inferId(path, payload, idOverride) {
  if (idOverride != null && Number.isFinite(idOverride)) return idOverride;
  const fromName = basename(path).match(/^(\d+)(?:\.foundry)?\.json$/);
  if (fromName) return Number(fromName[1]);
  const wgId = payload?.actor?.wgId ?? payload?.wgId;
  if (Number.isFinite(Number(wgId))) return Number(wgId);
  throw new Error(`${path}: pass --id <pcId> (filename was not <id>.foundry.json)`);
}

function ensurePendingListed(id) {
  const src = readFileSync(libPath, "utf8");
  if (src.includes(`PENDING_GOLDEN_IDS`) && new RegExp(`\\b${id}\\b`).test(src.split("PENDING_GOLDEN_IDS")[1]?.split("]")[0] ?? "")) {
    return;
  }
  if (!src.includes("PENDING_GOLDEN_IDS")) {
    throw new Error("test/golden/lib.mjs is missing PENDING_GOLDEN_IDS; add the id by hand");
  }
}

function ingestFile(path, { idOverride }) {
  const payload = JSON.parse(readFileSync(path, "utf8"));
  const errors = validateFoundryGolden(payload);
  if (errors.length) throw new Error(`${path}: ${errors.join("; ")}`);
  const id = inferId(path, payload, idOverride);
  const dest = resolve(fixtureDir, `${id}.foundry.json`);
  writeFileSync(dest, stringifyFoundryGolden(payload));
  ensurePendingListed(id);
  return { id, dest };
}

function runGoldenUpdate() {
  const r = spawnSync("npm", ["run", "golden:update"], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) throw new Error("golden:update failed");
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const written = opts.files.map((f) => ingestFile(resolve(f), opts));
  for (const row of written) console.log(`wrote ${row.dest}`);
  if (opts.update) runGoldenUpdate();
  else {
    const missingExport = written.filter((row) => !existsSync(resolve(fixtureDir, `${row.id}.json`)));
    if (missingExport.length) {
      console.warn("WG export fixtures still missing:", missingExport.map((r) => r.id).join(", "));
    }
    console.log("Next: npm run golden:update  (or re-run this command with --update)");
  }
}

export { ingestFile, parseArgs };
