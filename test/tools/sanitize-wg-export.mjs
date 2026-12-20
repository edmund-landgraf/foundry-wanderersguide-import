#!/usr/bin/env node
// Sanitize a WG v4 export for test/fixtures/pcs (matches existing fixture convention).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SANITIZED_NOTE =
  "user_id, timestamps, api_clients and library dumps (all_traits, all_sources, all_spells, raw_data_dump (only variables *_IDS/*_NAMES kept, WG computed-state evidence)) removed";

const TIMESTAMP_KEYS = new Set(["created_at", "updated_at", "deleted_at"]);

function stripTimestamps(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripTimestamps);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (TIMESTAMP_KEYS.has(k)) continue;
    out[k] = stripTimestamps(v);
  }
  return out;
}

function keepRawVariables(raw) {
  if (!raw?.variables || typeof raw.variables !== "object") return {};
  const variables = {};
  for (const [name, row] of Object.entries(raw.variables)) {
    if (!row || typeof row !== "object") continue;
    const isIds = /_IDS$/i.test(name);
    const isNames = /_NAMES$/i.test(name);
    if (isIds || isNames) variables[name] = row;
  }
  return Object.keys(variables).length ? { variables } : {};
}

export function sanitizeWgExport(exportJson) {
  const exp = structuredClone(exportJson);
  if (exp.character) {
    delete exp.character.user_id;
    delete exp.character.created_at;
    delete exp.character.updated_at;
    if (exp.character.details?.api_clients) delete exp.character.details.api_clients;
    exp.character = stripTimestamps(exp.character);
  }
  if (exp.content) {
    const dump = keepRawVariables(exp.content.raw_data_dump);
    delete exp.content.all_traits;
    delete exp.content.all_sources;
    delete exp.content.all_spells;
    delete exp.content._README;
    if (Object.keys(dump).length) exp.content.raw_data_dump = dump;
    else delete exp.content.raw_data_dump;
    exp.content = stripTimestamps(exp.content);
  }
  exp._sanitized = SANITIZED_NOTE;
  return exp;
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, " ")}\n`;
}

const defaultSources = {
  85: "D:/tmp/wgui-newpc/85.raw.json",
  86: "D:/tmp/wgui-newpc/86.raw.json",
  87: "D:/tmp/wgui-newpc/87.raw.json",
  88: "D:/tmp/wgui-newpc/88.raw.json",
  93: "D:/tmp/wgui-newpc/93.raw.json",
  94: "D:/tmp/wgui-newpc/94.raw.json",
  96: "D:/tmp/wgui-newpc/96.raw.json",
  97: "D:/tmp/wgui-newpc/97.raw.json",
  99: "D:/tmp/wgui-newpc/99.raw.json",
  100: "D:/tmp/wgui-newpc/100.raw.json",
  101: "D:/tmp/wgui-newpc/ex/101.raw.json",
  102: "D:/tmp/wgui-newpc/ex/102.raw.json",
  103: "D:/tmp/wgui-newpc/cl/103.raw.json",
  104: "D:/tmp/wgui-newpc/fg/104.raw.json",
  107: "D:/tmp/wgui-newpc/fg/107.raw.json",
  108: "D:/tmp/wgui-newpc/fg/108.raw.json",
  109: "D:/tmp/wgui-newpc/fg/109.raw.json",
};

const fixtureRoot = resolve(import.meta.dirname, "../fixtures/pcs");

export function ingestFromPaths(sources) {
  const written = [];
  for (const [id, src] of Object.entries(sources)) {
    const raw = JSON.parse(readFileSync(src, "utf8"));
    if (raw.version !== 4 || !raw.character?.id) throw new Error(`${src}: not a v4 character export`);
    const out = sanitizeWgExport(raw);
    const dest = resolve(fixtureRoot, `${id}.json`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, stableStringify(out));
    written.push({ id: Number(id), dest, class: out.character.details?.class?.name, name: out.character.name });
  }
  return written;
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const sources = {};
  if (args.length === 0) {
    Object.assign(sources, defaultSources);
  } else {
    for (let i = 0; i < args.length; i += 2) {
      const id = args[i];
      const path = args[i + 1];
      if (!id || !path) {
        console.error("Usage: sanitize-wg-export.mjs [<id> <path> ...]  (no args = default gap PC batch)");
        process.exit(1);
      }
      sources[id] = path;
    }
  }
  const written = ingestFromPaths(sources);
  for (const row of written) console.log(`wrote ${row.id} ${row.class} (${row.name})`);
}