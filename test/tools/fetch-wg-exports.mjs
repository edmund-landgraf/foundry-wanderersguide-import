#!/usr/bin/env node
// Fetch WG v4 JSON exports and write sanitized test fixtures.
// Requires a 36-character API key with access to the characters (GM of campaign 42).
//
//   set WGI_API_KEY=<uuid>
//   set WGI_FUNCTIONS_URL=https://amba.wandersguide.site/functions/v1   (optional)
//   node test/tools/fetch-wg-exports.mjs 105 106 110 111
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { exportCharacter } from "../../scripts/api.js";
import { PROD_FUNCTIONS_URL } from "../../scripts/constants.js";
import { ingestFromPaths, sanitizeWgExport } from "./sanitize-wg-export.mjs";

const ids = process.argv.slice(2).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
if (!ids.length) {
  console.error("Usage: fetch-wg-exports.mjs <wgCharacterId> [...]");
  process.exit(1);
}
const apiKey = process.env.WGI_API_KEY?.trim();
if (!apiKey || apiKey.length !== 36) {
  console.error("Set WGI_API_KEY to a 36-character Wanderer's Guide API client key with access to these PCs.");
  process.exit(1);
}
const baseUrl = (process.env.WGI_FUNCTIONS_URL || PROD_FUNCTIONS_URL).trim();
const opts = { baseUrl, apiKey };
const tmpDir = resolve(fileURLToPath(import.meta.url), "../../../.tmp-export");
const sources = {};
for (const id of ids) {
  console.log(`fetching ${id} from ${baseUrl} ...`);
  const json = await exportCharacter(opts, id);
  const path = resolve(tmpDir, `${id}.raw.json`);
  writeFileSync(path, `${JSON.stringify(json)}\n`);
  sources[id] = path;
}
const written = ingestFromPaths(sources);
for (const row of written) console.log(`fixture ${row.id} ${row.class} (${row.name})`);