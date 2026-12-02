/**
 * Upgrade wgi_rules to one PF2e release.
 * Refuses to run if the Foundry checkout is not that exact version, then runs
 * db/tools/sync-pf2e-catalog.mjs. Without --apply it only writes the diff report.
 *
 * Windows (local my-postgres, user appuser):
 *   node db/tools/upgrade-wgi-rules.mjs 8.7.2 D:\repos\foundryvtt_pf2e
 *   node db/tools/upgrade-wgi-rules.mjs 8.7.2 D:\repos\foundryvtt_pf2e --apply
 *
 * VPS (my-postgres, user postgres). The checkout must be the JSON git tag,
 * not the installed Foundry system (those packs are LevelDB):
 *   WGI_PG_USER=postgres node db/tools/upgrade-wgi-rules.mjs 8.7.2 /home/administrator/pf2e-8.7.2 --apply
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
const root = process.argv[3];
const apply = process.argv.includes("--apply");
if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !root) {
  console.error("usage: node db/tools/upgrade-wgi-rules.mjs <version> <foundryvtt_pf2e> [--apply]");
  process.exit(1);
}

const systemPath = path.join(root, "system.pf2e.json");
const system = JSON.parse(fs.readFileSync(systemPath, "utf8"));
if (system.version !== version) {
  console.error(`Foundry checkout is ${system.version}; refusing to upgrade wgi_rules to ${version}.`);
  process.exit(1);
}

const sync = path.join(path.dirname(fileURLToPath(import.meta.url)), "sync-pf2e-catalog.mjs");
const args = [sync, path.resolve(root)];
if (apply) args.push("--apply");
const result = spawnSync(process.execPath, args, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);
