#!/usr/bin/env node
/**
 * Refresh wgi_rules.wg_keyword_snapshot from live Wanderer's Guide content.
 *
 * Default source is production WG on vps-ahhh. Default target is vps-unwh.
 * Dry run unless --apply. Changed rows are new ids, removed ids, and rows whose
 * name, updated_at, or content JSON changed. search_tsv is ignored in the diff.
 *
 * Usage:
 *   node db/tools/refresh-wg-keyword-snapshot.mjs
 *   node db/tools/refresh-wg-keyword-snapshot.mjs --apply
 *   node db/tools/refresh-wg-keyword-snapshot.mjs --target local --apply
 *   node db/tools/refresh-wg-keyword-snapshot.mjs --apply-if-changed
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_TABLES = [
  "class", "ability_block", "item", "spell", "trait",
  "background", "archetype", "versatile_heritage", "ancestry", "content_source",
];

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const applyIfChanged = process.argv.includes("--apply-if-changed");
const apply = process.argv.includes("--apply") || applyIfChanged;
const target = arg("--target") ?? "vps";
const source = arg("--source") ?? "production";

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
}

export function contentFingerprint(row) {
  const copy = { ...(row ?? {}) };
  delete copy.search_tsv;
  return createHash("sha256").update(stableJson(copy)).digest("hex");
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function diffSnapshots(currentRows, liveRows) {
  const current = new Map(currentRows.map((row) => [`${row.sourceTable}:${row.wgId}`, row]));
  const live = new Map(liveRows.map((row) => [`${row.sourceTable}:${row.wgId}`, row]));
  const added = [];
  const changed = [];
  const removed = [];
  for (const [key, row] of live) {
    const prev = current.get(key);
    if (!prev) added.push(row);
    else if (
      prev.wgName !== row.wgName
      || String(prev.updatedAt ?? "") !== String(row.updatedAt ?? "")
      || prev.fingerprint !== row.fingerprint
    ) changed.push(row);
  }
  for (const [key, row] of current) {
    if (!live.has(key)) removed.push(row);
  }
  return { added, changed, removed };
}

function run(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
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

function loadLiveRows() {
  const rows = [];
  for (const table of SOURCE_TABLES) {
    const sql = `SELECT json_build_object('sourceTable', '${table}', 'wgId', id, 'wgName', name, 'updatedAt', updated_at, 'row', to_jsonb(t)) FROM ${table} t ORDER BY id;`;
    for (const line of psqlSource(sql).split(/\r?\n/).filter(Boolean)) {
      const parsed = JSON.parse(line);
      rows.push({
        sourceTable: parsed.sourceTable,
        wgId: Number(parsed.wgId),
        wgName: parsed.wgName,
        updatedAt: parsed.updatedAt,
        row: parsed.row,
        fingerprint: contentFingerprint(parsed.row),
      });
    }
  }
  return rows;
}

function loadCurrentRows() {
  const sql = `SELECT json_build_object('sourceTable', source_table, 'wgId', wg_id, 'wgName', wg_name, 'updatedAt', row_data->>'updated_at', 'row', row_data) FROM wg_keyword_snapshot ORDER BY source_table, wg_id;`;
  return psqlTarget(sql).split(/\r?\n/).filter(Boolean).map((line) => {
    const parsed = JSON.parse(line);
    return {
      sourceTable: parsed.sourceTable,
      wgId: Number(parsed.wgId),
      wgName: parsed.wgName,
      updatedAt: parsed.updatedAt,
      row: parsed.row,
      fingerprint: contentFingerprint(parsed.row),
    };
  });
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

function applySql(diff) {
  const { database, repo } = provenance();
  const statements = ["BEGIN;"];
  for (const row of diff.removed) {
    statements.push(`DELETE FROM wg_keyword_snapshot WHERE source_table = ${dollarQuote(row.sourceTable)} AND wg_id = ${row.wgId};`);
  }
  for (const row of [...diff.added, ...diff.changed]) {
    const sourceRef = `public.${row.sourceTable}#${row.wgId}`;
    statements.push(`
INSERT INTO wg_keyword_snapshot (source_table, wg_id, wg_name, row_data, source_database, source_repo, source_ref, captured_at)
VALUES (${dollarQuote(row.sourceTable)}, ${row.wgId}, ${dollarQuote(row.wgName ?? "")}, ${dollarQuote(row.row)}::jsonb, ${dollarQuote(database)}, ${dollarQuote(repo)}, ${dollarQuote(sourceRef)}, now())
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

function rebuildSql() {
  const match046 = readFileSync(join(ROOT, "db/migrations/046_wg_catalog_matches_unresolved.sql"), "utf8");
  const match049 = readFileSync(join(ROOT, "db/migrations/049_wg_all_tables_catalog_matches.sql"), "utf8");
  const itemAlias = readFileSync(join(ROOT, "db/tools/rebuild-wg-item-alias-matches.sql"), "utf8");
  const classArchetype = readFileSync(join(ROOT, "db/tools/rebuild-wg-class-archetype-matches.sql"), "utf8");
  return `
BEGIN;
DELETE FROM wg_rule_select_options;
DELETE FROM wg_rule_operations;
DELETE FROM wg_rule_objects;
INSERT INTO wg_rule_objects
  (source_table, wg_id, wg_name, wg_type, wg_level, wg_content_source_id, source_term_snapshot_id)
SELECT s.source_table, s.wg_id, s.wg_name,
       s.row_data->>'type',
       CASE WHEN s.source_table = 'spell' THEN NULLIF(s.row_data->>'rank', '')::integer
            ELSE NULLIF(s.row_data->>'level', '')::integer END,
       NULLIF(s.row_data->>'content_source_id', '')::bigint,
       s.snapshot_id
FROM wg_keyword_snapshot s
WHERE s.source_table IN ('class', 'ability_block', 'item', 'spell');
INSERT INTO wg_rule_operations
  (rule_object_id, operation_index, operation_id, operation_type, operation_data)
SELECT o.rule_object_id, x.operation_index - 1,
       x.operation->>'id', x.operation->>'type',
       COALESCE(x.operation->'data', '{}'::jsonb)
FROM wg_rule_objects o
JOIN wg_keyword_snapshot s ON s.source_table = o.source_table AND s.wg_id = o.wg_id
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(s.row_data->'operations') = 'array' THEN s.row_data->'operations' ELSE '[]'::jsonb END
) WITH ORDINALITY AS x(operation, operation_index);
INSERT INTO wg_rule_select_options
  (rule_operation_id, option_index, option_id, option_type, option_title, option_data)
SELECT r.rule_operation_id, x.option_index - 1,
       x.option->>'id', x.option->>'type', x.option->>'title', x.option
FROM wg_rule_operations r
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.operation_data->'optionsPredefined', '[]'::jsonb))
  WITH ORDINALITY AS x(option, option_index)
WHERE r.operation_type = 'select';
DELETE FROM wg_pf2e_keyword_matches m
WHERE m.source_table = 'ability_block'
  AND NOT EXISTS (
    SELECT 1 FROM wg_keyword_snapshot s
    WHERE s.source_table = 'ability_block' AND s.wg_id = m.wg_id
  );
INSERT INTO wg_pf2e_keyword_matches
  (source_table, wg_id, wg_name, class_id, pf2e_keyword_id, match_strategy, status, evidence_ref, notes)
SELECT s.source_table, s.wg_id, s.wg_name, k.class_id, k.keyword_id,
       'exact', 'active',
       'WG snapshot ' || s.source_ref || '; PF2e keyword catalog ' || k.source_path,
       'Exact text match only; no rename or semantic inference.'
FROM wg_keyword_snapshot s
JOIN pf2e_class_keywords k
  ON s.source_table = 'ability_block' AND lower(s.wg_name) = lower(k.pf2e_name)
WHERE NOT EXISTS (
  SELECT 1 FROM wg_pf2e_keyword_matches m
  WHERE m.source_table = s.source_table AND m.wg_id = s.wg_id
    AND m.class_id = k.class_id AND m.pf2e_keyword_id = k.keyword_id
);
COMMIT;
${match046}
${match049}
BEGIN;
${itemAlias}
COMMIT;
BEGIN;
${classArchetype}
COMMIT;
`;
}

function backupTarget() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (target === "local") {
    const out = join(ROOT, "db/reports", `wgi_rules-snapshot-backup-${stamp}.sql`);
    mkdirSync(dirname(out), { recursive: true });
    const dump = run("docker", ["exec", "my-postgres", "pg_dump", "-U", "appuser", "-d", "wgi_rules", "-t", "wg_keyword_snapshot", "-t", "wg_pf2e_catalog_matches", "-t", "wg_rule_objects", "-t", "wg_rule_operations", "-t", "wg_rule_select_options", "-t", "wg_pf2e_keyword_matches"]);
    writeFileSync(out, dump);
    return out;
  }
  const remote = `/tmp/wgi_rules-snapshot-backup-${stamp}.sql`;
  run("ssh", ["-o", "BatchMode=yes", "vps-unwh", `docker exec my-postgres pg_dump -U postgres -d wgi_rules -t wg_keyword_snapshot -t wg_pf2e_catalog_matches -t wg_rule_objects -t wg_rule_operations -t wg_rule_select_options -t wg_pf2e_keyword_matches > ${remote}`]);
  return remote;
}

function summarize(diff, liveRows) {
  const byTable = {};
  for (const table of SOURCE_TABLES) {
    byTable[table] = {
      live: liveRows.filter((row) => row.sourceTable === table).length,
      added: diff.added.filter((row) => row.sourceTable === table).length,
      changed: diff.changed.filter((row) => row.sourceTable === table).length,
      removed: diff.removed.filter((row) => row.sourceTable === table).length,
    };
  }
  return byTable;
}

const isDirect = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const liveRows = loadLiveRows();
  const currentRows = loadCurrentRows();
  const diff = diffSnapshots(currentRows, liveRows);
  const report = {
    generatedAt: new Date().toISOString(),
    source,
    target,
    apply: false,
    liveRows: liveRows.length,
    currentRows: currentRows.length,
    added: diff.added.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
    tables: summarize(diff, liveRows),
  };
  const reportPath = join(ROOT, "db/reports", `wg-keyword-snapshot-refresh-${target}.json`);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  const dirty = diff.added.length + diff.changed.length + diff.removed.length;
  if (!apply || (applyIfChanged && dirty === 0)) {
    console.error(dirty === 0
      ? `No source changes. Report written to ${reportPath}.`
      : `Dry run. Report written to ${reportPath}. Re-run with --apply to write ${target}.`);
    process.exit(0);
  }
  report.apply = true;
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const backup = backupTarget();
  console.error(`Backup: ${backup}`);
  psqlTarget(applySql(diff));
  psqlTarget(rebuildSql());
  const stamp = psqlTarget("SELECT json_build_object('capturedAt', max(captured_at), 'rows', count(*)) FROM wg_keyword_snapshot;");
  const matches = psqlTarget("SELECT json_build_object('active', count(*) FILTER (WHERE status = 'active'), 'itemLegacy', count(*) FILTER (WHERE evidence_ref LIKE '[item-legacy]%'), 'itemPunct', count(*) FILTER (WHERE evidence_ref LIKE '[item-punct]%')) FROM wg_pf2e_catalog_matches;");
  console.log(stamp.trim());
  console.log(matches.trim());
}
