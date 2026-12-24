#!/usr/bin/env node
/**
 * Refresh WG class_archetype rows and match them to PF2e class features.
 *
 * class_archetype is not in wg_keyword_snapshot. The source rows live in
 * wg_source_entity_snapshot. Default source is production WG on vps-ahhh.
 * Default target is vps-unwh. Dry run unless --apply.
 *
 * Usage:
 *   node db/tools/match-wg-class-archetypes.mjs
 *   node db/tools/match-wg-class-archetypes.mjs --target local --source local
 *   node db/tools/match-wg-class-archetypes.mjs --target local --source local --apply
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const apply = process.argv.includes("--apply");
const target = arg("--target") ?? "vps";
const source = arg("--source") ?? "production";

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
}

function run(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `${command} exited ${result.status}`).trim());
  }
  return result.stdout;
}

function psqlTarget(sql) {
  if (target === "local") {
    return run("docker", ["exec", "-i", "my-postgres", "psql", "-U", "appuser", "-d", "wgi_rules", "-v", "ON_ERROR_STOP=1", "-At"], sql);
  }
  if (target === "vps") {
    return run("ssh", ["-o", "BatchMode=yes", "vps-unwh", "docker exec -i my-postgres psql -U postgres -d wgi_rules -v ON_ERROR_STOP=1 -At"], sql);
  }
  throw new Error(`unknown --target ${target}`);
}

function psqlSource(sql) {
  if (source === "local") {
    return run("docker", ["exec", "-i", "wanderers-guide-db-1", "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-At"], sql);
  }
  if (source === "production") {
    return run("ssh", ["-o", "BatchMode=yes", "vps-ahhh", "docker exec -i wanderers-guide-db-1 psql -U postgres -d postgres -v ON_ERROR_STOP=1 -At"], sql);
  }
  throw new Error(`unknown --source ${source}`);
}

function dollarQuote(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let tag = "wgi";
  while (text.includes(`$${tag}$`)) tag += "x";
  return `$${tag}$${text}$${tag}$`;
}

function provenance() {
  if (source === "production") {
    return { database: "wanderers-guide-postgres", repo: "vps-ahhh:wanderers-guide-db-1" };
  }
  return { database: "wanderers-guide-postgres", repo: "local:wanderers-guide-db-1" };
}

export function classArchetypeCandidates(name) {
  const trimmed = String(name ?? "").trim();
  const out = [];
  if (trimmed) out.push({ rule: "exact", candidate: trimmed });
  const suffix = trimmed.includes(" - ") ? trimmed.split(" - ")[0].trim() : "";
  if (suffix && suffix !== trimmed) out.push({ rule: "class-suffix", candidate: suffix });
  if (trimmed) out.push({ rule: "way-of", candidate: `Way of the ${trimmed}` });
  return out;
}

function loadLiveRows() {
  const sql = `SELECT json_build_object('wgId', id, 'wgName', name, 'updatedAt', updated_at, 'row', to_jsonb(t)) FROM class_archetype t ORDER BY id;`;
  return psqlSource(sql).split(/\r?\n/).filter(Boolean).map((line) => {
    const parsed = JSON.parse(line);
    return {
      wgId: Number(parsed.wgId),
      wgName: parsed.wgName,
      updatedAt: parsed.updatedAt,
      row: parsed.row,
    };
  });
}

function loadCurrentRows() {
  const sql = `SELECT json_build_object('wgId', wg_id, 'wgName', wg_name, 'updatedAt', row_data->>'updated_at') FROM wg_source_entity_snapshot WHERE source_table = 'class_archetype' ORDER BY wg_id;`;
  return psqlTarget(sql).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function snapshotSql(liveRows) {
  const { database, repo } = provenance();
  const statements = ["BEGIN;"];
  const liveIds = liveRows.map((row) => row.wgId);
  statements.push(
    liveIds.length
      ? `DELETE FROM wg_source_entity_snapshot WHERE source_table = 'class_archetype' AND wg_id NOT IN (${liveIds.join(",")});`
      : `DELETE FROM wg_source_entity_snapshot WHERE source_table = 'class_archetype';`,
  );
  for (const row of liveRows) {
    statements.push(`
INSERT INTO wg_source_entity_snapshot (source_table, wg_id, wg_name, row_data, source_database, source_repo, source_ref, captured_at)
VALUES ('class_archetype', ${row.wgId}, ${dollarQuote(row.wgName ?? "")}, ${dollarQuote(row.row)}::jsonb, ${dollarQuote(database)}, ${dollarQuote(repo)}, ${dollarQuote(`public.class_archetype#${row.wgId}`)}, now())
ON CONFLICT (source_table, wg_id) DO UPDATE SET
  wg_name = EXCLUDED.wg_name,
  row_data = EXCLUDED.row_data,
  source_database = EXCLUDED.source_database,
  source_repo = EXCLUDED.source_repo,
  source_ref = EXCLUDED.source_ref,
  captured_at = now();`);
  }
  statements.push("COMMIT;");
  return statements.join("\n");
}

function previewSql() {
  return `
SELECT json_build_object(
  'wgId', s.wg_id,
  'wgName', s.wg_name,
  'classId', s.row_data->>'class_id',
  'status', m.status,
  'strategy', m.match_strategy,
  'pf2eName', m.pf2e_name,
  'evidence', m.evidence_ref
)
FROM wg_source_entity_snapshot s
LEFT JOIN wg_pf2e_catalog_matches m
  ON m.source_table = 'class_archetype' AND m.wg_id = s.wg_id
WHERE s.source_table = 'class_archetype'
ORDER BY s.wg_id;
`;
}

const isDirect = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const liveRows = loadLiveRows();
  const currentRows = loadCurrentRows();
  const currentIds = new Set(currentRows.map((row) => Number(row.wgId)));
  const liveIds = new Set(liveRows.map((row) => row.wgId));
  const report = {
    generatedAt: new Date().toISOString(),
    source,
    target,
    apply: false,
    liveRows: liveRows.length,
    currentRows: currentRows.length,
    added: liveRows.filter((row) => !currentIds.has(row.wgId)).map((row) => row.wgName),
    removed: currentRows.filter((row) => !liveIds.has(Number(row.wgId))).map((row) => row.wgName),
    rows: liveRows.map((row) => ({ wgId: row.wgId, wgName: row.wgName, candidates: classArchetypeCandidates(row.wgName) })),
  };
  const reportPath = join(ROOT, "db/reports", `wg-class-archetype-matches-${target}.json`);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (!apply) {
    console.error(`Dry run. Report written to ${reportPath}. Re-run with --apply to write ${target}.`);
    process.exit(0);
  }
  psqlTarget(snapshotSql(liveRows));
  psqlTarget(readFileSync(join(ROOT, "db/tools/rebuild-wg-class-archetype-matches.sql"), "utf8"));
  const matches = psqlTarget(previewSql()).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  report.apply = true;
  report.matches = matches;
  report.active = matches.filter((row) => row.status === "active").length;
  report.unresolved = matches.filter((row) => row.status === "unresolved").length;
  report.ambiguous = matches.filter((row) => row.status === "ambiguous").length;
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ active: report.active, unresolved: report.unresolved, ambiguous: report.ambiguous, matches }, null, 2));
}
