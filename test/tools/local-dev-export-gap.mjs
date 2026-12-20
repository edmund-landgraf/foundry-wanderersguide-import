#!/usr/bin/env node
// Export gap PCs 105/106/110/111 from the local Docker Wanderer's Guide stack.
// Uses the documented local SERVICE_ROLE_KEY from wanderers-guide .env.docker.example.
// Adds a temporary API client + character grants, fetches full v4 JSON, writes fixtures, then removes the client.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportCharacter } from "../../scripts/api.js";
import { ingestFromPaths } from "./sanitize-wg-export.mjs";

const IDS = [105, 106, 110, 111];
const GM_AUTH_USER = "a61ffe5f-bde0-4a98-a1f0-cb6aa9938725";
const PUBLIC_USER_NUMERIC_ID = 29;
const FUNCTIONS_URL = (process.env.WGI_FUNCTIONS_URL || "http://127.0.0.1:8000/functions/v1").replace(/\/$/, "");
const REST_URL = FUNCTIONS_URL.replace(/\/functions\/v1$/, "/rest/v1");
const SERVICE_ROLE =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaXNzIjoic3VwYWJhc2UiLCJpYXQiOjE3Nzc3ODA4MDAsImV4cCI6MTkzNTU0NzIwMH0.-gPv6F6OJFqUf4v404Lkn2oPDmJT7_dT3e5FdESs8NM";
const CLIENT_NAME = "fixture-export-temp";

const headers = {
  apikey: SERVICE_ROLE,
  Authorization: `Bearer ${SERVICE_ROLE}`,
  "Content-Type": "application/json",
  Prefer: "return=representation",
};

async function rest(path, init = {}) {
  const res = await fetch(`${REST_URL}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`REST ${path} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

const tmpDir = resolve(fileURLToPath(import.meta.url), "../../../.tmp-export");
mkdirSync(tmpDir, { recursive: true });

const [pu] = await rest(`/public_user?id=eq.${PUBLIC_USER_NUMERIC_ID}&select=id,api,user_id`);
if (!pu || pu.user_id !== GM_AUTH_USER) throw new Error("expected local GM public_user row");
const api = structuredClone(pu.api ?? {});
api.clients = (api.clients ?? []).filter((c) => c?.name !== CLIENT_NAME);
const clientId = randomUUID();
const apiKey = randomUUID();
api.clients.push({ id: clientId, name: CLIENT_NAME, description: "temporary fixture export", api_key: apiKey });
await rest(`/public_user?id=eq.${PUBLIC_USER_NUMERIC_ID}`, { method: "PATCH", body: JSON.stringify({ api }) });

for (const id of IDS) {
  const [row] = await rest(`/character?id=eq.${id}&select=id,details`);
  const details = structuredClone(row.details ?? {});
  details.api_clients = details.api_clients ?? { client_access: [] };
  details.api_clients.client_access = (details.api_clients.client_access ?? []).filter(
    (g) => g?.clientId !== clientId,
  );
  details.api_clients.client_access.push({
    clientId,
    publicUserId: String(PUBLIC_USER_NUMERIC_ID),
    addedAt: Date.now(),
  });
  await rest(`/character?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ details }) });
}

const sources = {};
try {
  for (const id of IDS) {
    const json = await exportCharacter({ baseUrl: FUNCTIONS_URL, apiKey }, id);
    const path = resolve(tmpDir, `${id}.raw.json`);
    writeFileSync(path, `${JSON.stringify(json)}\n`);
    sources[id] = path;
  }
  const written = ingestFromPaths(sources);
  for (const row of written) console.log(`fixture ${row.id} ${row.class} (${row.name})`);
} finally {
  api.clients = (api.clients ?? []).filter((c) => c?.name !== CLIENT_NAME);
  await rest(`/public_user?id=eq.${PUBLIC_USER_NUMERIC_ID}`, { method: "PATCH", body: JSON.stringify({ api }) });
  for (const id of IDS) {
    const [row] = await rest(`/character?id=eq.${id}&select=id,details`);
    const details = structuredClone(row.details ?? {});
    if (details.api_clients?.client_access) {
      details.api_clients.client_access = details.api_clients.client_access.filter((g) => g?.clientId !== clientId);
      await rest(`/character?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ details }) });
    }
  }
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}