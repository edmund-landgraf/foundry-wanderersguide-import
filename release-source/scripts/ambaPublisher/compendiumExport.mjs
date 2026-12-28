// World compendium copies for published scenes and NPCs (#436).
const SCOPE = "amba-bridge";
const TYPES = ["Scene", "Actor"];

function documentById(collection, id) {
  if (!collection || !id) return undefined;
  if (typeof collection.get === "function") return collection.get(id);
  return (collection.contents ?? (Array.isArray(collection) ? collection : [])).find(doc => doc.id === id);
}

/** Select only documents published by this job. Never copy PCs or skipped candidates. */
export function compendiumSources(manifest, results, game) {
  const candidates = new Map((manifest?.candidates ?? []).map(c => [c.id, c]));
  const selected = { Scene: [], Actor: [] };
  const seen = { Scene: new Set(), Actor: new Set() };
  for (const [type, rows, collection] of [
    ["Scene", results?.scenes, game?.scenes],
    ["Actor", results?.actors, game?.actors],
  ]) {
    for (const row of rows ?? []) {
      const candidate = candidates.get(row.candidateId);
      if (!candidate || ["unsupported", "skipped-by-selection"].includes(candidate.status)) continue;
      if (type === "Scene" && !["map", "map-reference"].includes(candidate.kind)) continue;
      if (type === "Actor" && !["narrative-npc", "creature"].includes(candidate.kind)) continue;
      const doc = documentById(collection, row.id);
      if (!doc || seen[type].has(doc.id) || (type === "Actor" && doc.type !== "npc")) continue;
      seen[type].add(doc.id);
      selected[type].push(doc);
    }
  }
  return selected;
}

export function compendiumName(moduleId, type) {
  if (!moduleId || !TYPES.includes(type)) throw new Error("A module ID and supported document type are required");
  const id = String(moduleId).toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `amba-${id}-${type.toLowerCase()}s`;
}

/** Strip world-only scene links and legacy private NPC notes from reusable copies. */
export function compendiumData(source, type) {
  if (!source?.uuid || typeof source.toObject !== "function") throw new Error("Source document lacks a UUID or data");
  const data = source.toObject();
  delete data._id;
  delete data._stats;
  data.folder = null;
  data.ownership = { default: 0 };
  data.flags = { ...data.flags, [SCOPE]: { ...data.flags?.[SCOPE], compendiumSourceUuid: source.uuid } };
  if (type === "Scene") {
    for (const key of ["tokens", "notes", "sounds", "regions"]) if (key in data) data[key] = [];
    for (const key of ["journal", "journalEntry", "playlist", "playlistSound"]) if (key in data) data[key] = null;
    if ("active" in data) data.active = false;
  } else if (type === "Actor") {
    if (data.system?.details && "privateNotes" in data.system.details) {
      data.system = { ...data.system, details: { ...data.system.details, privateNotes: "" } };
    }
    delete data.flags[SCOPE].privateNotes;
    delete data.flags[SCOPE].gmPrivateHtml;
  }
  return data;
}

/** Copy into an explicitly supplied world pack. Match by source UUID, never by name. */
export async function copyToCompendium(pack, documents, type) {
  if (!pack || pack.locked) throw new Error("Compendium is unavailable or locked");
  if (typeof pack.getDocuments !== "function" || typeof pack.documentClass?.create !== "function") {
    throw new Error("Compendium document API is unavailable");
  }
  const existing = await pack.getDocuments();
  const bySource = new Map();
  for (const doc of existing) {
    const source = doc.flags?.[SCOPE]?.compendiumSourceUuid;
    if (source) {
      if (bySource.has(source)) throw new Error("Compendium contains duplicate source UUIDs");
      bySource.set(source, doc);
    }
  }
  const copied = [];
  for (const source of documents) {
    const data = compendiumData(source, type);
    const previous = bySource.get(source.uuid);
    if (previous) {
      if (typeof previous.update !== "function") throw new Error("Compendium entry cannot be updated");
      await previous.update(data);
      copied.push(previous);
    } else {
      const created = await pack.documentClass.create(data, { pack: pack.collection });
      if (!created) throw new Error("Compendium entry creation failed");
      bySource.set(source.uuid, created);
      copied.push(created);
    }
  }
  return copied;
}

function isPrivatePack(pack) {
  const access = pack?.ownership;
  return Boolean(access && ["NONE", 0].includes(access.PLAYER) && ["NONE", 0].includes(access.TRUSTED));
}

/** Only reuse packs recorded by Bridge. Never overwrite a same-named user pack. */
async function managedPack(game, PackClass, moduleId, title, type) {
  const name = compendiumName(moduleId, type);
  const key = `world.${name}`;
  const settings = game?.settings;
  if (typeof settings?.get !== "function" || typeof settings?.set !== "function") {
    throw new Error("Compendium registry settings are unavailable");
  }
  const registry = settings.get(SCOPE, "compendiumPacks") ?? {};
  let pack = game.packs?.get?.(key);
  if (pack) {
    if (registry[key] !== moduleId || pack.documentName !== type) throw new Error("A conflicting compendium already exists");
    if (!isPrivatePack(pack)) throw new Error("Compendium must be GM-only before it can be updated");
    return pack;
  }
  if (typeof PackClass?.createCompendium !== "function") throw new Error("Compendium creation API is unavailable");
  pack = await PackClass.createCompendium({
    name, label: `${title || "AMBA"} — ${type === "Scene" ? "Maps" : "NPCs"}`,
    type, package: "world", ownership: { PLAYER: "NONE", TRUSTED: "NONE", ASSISTANT: "OWNER", GAMEMASTER: "OWNER" },
  });
  if (!pack || pack.collection !== key || pack.documentName !== type) throw new Error("Unexpected compendium identity");
  if (!isPrivatePack(pack) && typeof pack.configure === "function") {
    await pack.configure({ ownership: { PLAYER: "NONE", TRUSTED: "NONE", ASSISTANT: "OWNER", GAMEMASTER: "OWNER" } });
  }
  if (!isPrivatePack(pack)) throw new Error("New compendium could not be verified as GM-only");
  await settings.set(SCOPE, "compendiumPacks", { ...registry, [key]: moduleId });
  return pack;
}

/** Export after publishing has finished, leaving world documents intact. */
export async function exportPublishedCompendiums(manifest, results, env = {}) {
  if (!env.exportCompendiums) return [];
  const game = env.game;
  if (game?.user?.isGM !== true) throw new Error("Only a GM can export compendiums");
  const moduleId = manifest?.source?.moduleId;
  if (!moduleId) throw new Error("A module ID is required for compendium export");
  const PackClass = env.CompendiumCollection ?? globalThis.foundry?.documents?.collections?.CompendiumCollection ?? globalThis.CompendiumCollection;
  const sources = compendiumSources(manifest, results, game);
  const exported = [];
  for (const type of TYPES) {
    if (!sources[type].length) continue;
    try {
      const pack = await managedPack(game, PackClass, moduleId, manifest.source?.moduleTitle, type);
      const copies = await copyToCompendium(pack, sources[type], type);
      exported.push({ type, pack: pack.collection, count: copies.length });
    } catch (err) {
      results.errors.push({ candidateId: `compendium:${type}`, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return exported;
}
