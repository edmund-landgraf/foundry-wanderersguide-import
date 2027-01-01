// Pure helpers for Foundry golden .foundry.json files (AMBA_REUSE_PLAN gate 1 / issue #25).
// Live capture still has to run inside a PF2e world; this only shapes, filters, and validates JSON.

const SECRET_KEYS = new Set(["user_id", "api_key", "apiKey", "Authorization", "authorization", "token", "password"]);

export function indexRowFromMatch(row) {
  if (!row) return null;
  const uuid = row.uuid;
  if (!uuid) return null;
  return {
    type: row.type,
    slug: row.slug ?? null,
    name: row.name,
    level: row.level ?? null,
    uuid,
  };
}

/** Keep one index row per matched UUID, in plan order. */
export function relevantIndexRows(matched) {
  const seen = new Set();
  const rows = [];
  for (const entry of matched ?? []) {
    const row = indexRowFromMatch(entry.match);
    if (!row || seen.has(row.uuid)) continue;
    seen.add(row.uuid);
    rows.push(row);
  }
  return rows;
}

export function foundryGoldenNote({ foundry = "v14", pf2e = "unknown", capturedAt = null } = {}) {
  const day = capturedAt ?? new Date().toISOString().slice(0, 10);
  return `Compendium index rows relevant to this PC and summarizeActor() of the imported actor, captured from local Foundry ${foundry} / PF2e ${pf2e} on ${day}.`;
}

export function formatFoundryGolden({ index, actor, foundry, pf2e, capturedAt, note } = {}) {
  return {
    note: note ?? foundryGoldenNote({ foundry, pf2e, capturedAt }),
    index: index ?? [],
    actor: actor ?? null,
  };
}

function walkSecrets(value, path, hits) {
  if (value == null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkSecrets(v, `${path}[${i}]`, hits));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEYS.has(k)) hits.push(`${path}.${k}`);
    walkSecrets(v, `${path}.${k}`, hits);
  }
}

const ACTOR_ITEM_KEYS = new Set(["type", "name", "slug", "kind", "wgContentId", "ours", "rank", "entryMode", "runes", "material"]);

export function validateFoundryGolden(payload, { requireActor = true } = {}) {
  const errors = [];
  if (!payload || typeof payload !== "object") return ["payload must be an object"];
  if (typeof payload.note !== "string" || !payload.note.includes("summarizeActor()")) {
    errors.push("note must describe a live summarizeActor() capture");
  }
  if (!Array.isArray(payload.index)) errors.push("index must be an array");
  else {
    payload.index.forEach((row, i) => {
      if (!row?.uuid || typeof row.uuid !== "string" || !row.uuid.startsWith("Compendium.")) {
        errors.push(`index[${i}].uuid must be a Compendium.* UUID from a live pack index`);
      }
      if (!row?.type || !row?.name) errors.push(`index[${i}] needs type and name`);
    });
  }
  if (requireActor && (payload.actor == null || typeof payload.actor !== "object")) {
    errors.push("actor is required (summarizeActor of the imported actor)");
  }
  if (payload.actor && typeof payload.actor === "object") {
    for (const key of ["name", "level", "hpMax", "attributes", "languages", "items"]) {
      if (payload.actor[key] == null) errors.push(`actor.${key} is required`);
    }
    if (Array.isArray(payload.actor.items)) {
      payload.actor.items.forEach((item, i) => {
        const keys = Object.keys(item ?? {});
        const extra = keys.filter((k) => !ACTOR_ITEM_KEYS.has(k));
        if (extra.length) errors.push(`actor.items[${i}] has unexpected keys: ${extra.join(", ")}`);
      });
    }
  }
  walkSecrets(payload, "root", errors);
  return errors;
}

export function stringifyFoundryGolden(payload) {
  return `${JSON.stringify(payload, null, 1)}\n`;
}
