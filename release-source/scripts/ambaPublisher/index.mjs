import { PUBLISH_PROTOCOL, installedBridgeVersion, warnPublishCompatibility } from "./publishCompatibility.mjs";

const FLAG_SCOPE = "amba-bridge";

/** http(s) origin only. Drops credentials, a query, and a hash so a setting cannot redirect the job token. */
export function safeHttpOrigin(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.username || url.password || url.search || url.hash) return "";
    return url.origin;
  } catch {
    return "";
  }
}

export function provenanceFlags(candidate) {
  return candidate?.provenance ?? {};
}

export function existingOrigin(document) {
  return document?.flags?.[FLAG_SCOPE]?.origin;
}

export function shouldSkipWguiActor(document) {
  return existingOrigin(document) === "wgui";
}

const WGUI_MODULE_ID = "foundry-wanderersguide-import";

/** A world character imported from Wanderer's Guide (WGUI) or tagged by AMBA as WGUI-origin. */
export function isWguiCharacter(actor) {
  if (!actor) return false;
  if (existingOrigin(actor) === "wgui") return true;
  if (actor.type && actor.type !== "character") return false;
  const wg = actor.flags?.[WGUI_MODULE_ID];
  return Boolean(wg && (wg.wgId != null || wg.wgCampaignId != null));
}

export function worldHasWguiCharacters(gameLike) {
  const actors = gameLike?.actors;
  const list = Array.isArray(actors) ? actors : actors?.contents ?? (actors ? [...actors] : []);
  return list.some((actor) => isWguiCharacter(actor));
}

export function upsertKey(candidate) {
  return candidate?.provenance?.artifactId || candidate?.ambaId;
}

export async function pickupPublishJob(baseUrl, jobId, token, gameLike = globalThis.game) {
  if (globalThis.game?.user && globalThis.game.user.isGM === false) throw new Error("Only a GM can pick up an AMBA publish job");
  // Unversioned alias of /api/v1/foundry/publish-jobs (mountJsonApi mounts both prefixes).
  const url = `${String(baseUrl).replace(/\/$/, "")}/api/foundry/publish-jobs/${encodeURIComponent(jobId)}?token=${encodeURIComponent(token)}&bridgeVersion=${encodeURIComponent(installedBridgeVersion(gameLike))}&publishProtocol=${PUBLISH_PROTOCOL}`;
  // Token rides in the query only: a custom header would force a CORS preflight from the Foundry origin.
  const response = await fetch(url);
  if (!response.ok) {
    let detail = response.status === 404 ? "Publish job expired or not found. Create a new one." : `Publish job pickup failed (${response.status})`;
    try {
      const body = await response.json();
      if (body?.error) detail = body.error;
    } catch {
      // non-JSON error body
    }
    throw new Error(detail);
  }
  const job = await response.json();
  warnPublishCompatibility(job, gameLike);
  return job;
}

/** Used when AMBA has not measured a map grid yet. Later publishes can send cellSize. */
export const DEFAULT_SCENE_GRID = 28;

/** Pixel size AMBA actually measured. Missing size must not become a 100x100 scene. */
export function explicitSceneSize(candidate) {
  const width = Number(candidate?.media?.width);
  const height = Number(candidate?.media?.height);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

/**
 * AMBA map scale ("5 ft", "5 feet", "1.5 m", "5ft") to Foundry grid distance and units.
 * Anything else returns null so Foundry keeps its own default. Never NaN.
 */
export function parseGridScale(scale) {
  if (typeof scale !== "string") return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ft|feet|foot|'|m|meters?|metres?|mi|miles?|km|kilometers?|kilometres?|yd|yards?)\.?\s*$/i.exec(scale);
  if (!match) return null;
  const distance = Number(match[1]);
  if (!Number.isFinite(distance) || distance <= 0) return null;
  const unit = match[2].toLowerCase();
  const units = unit === "'" || unit.startsWith("f") ? "ft"
    : unit === "m" || unit.startsWith("met") ? "m"
    : unit.startsWith("mi") ? "mi"
    : unit.startsWith("k") ? "km"
    : "yd";
  return { distance, units };
}

export function sceneCreatePayload(candidate, stagedPath) {
  const grid = candidate.grid ?? {};
  const measured = parseGridScale(grid.scale);
  const scaleFields = measured ? { distance: measured.distance, units: measured.units } : {};
  const columns = grid.columns;
  const rows = grid.rows;
  const explicit = explicitSceneSize(candidate);
  const width = explicit?.width ?? ((columns ?? 1) * (grid.cellSize ?? DEFAULT_SCENE_GRID));
  const height = explicit?.height ?? ((rows ?? 1) * (grid.cellSize ?? DEFAULT_SCENE_GRID));
  const cell =
    candidate.media?.width && columns
      ? Math.max(20, Math.round(candidate.media.width / columns))
      : Math.max(20, grid.cellSize ?? DEFAULT_SCENE_GRID);
  if (grid.calibration === "stale") {
    return {
      name: candidate.title,
      ...(explicit ? { width: explicit.width, height: explicit.height } : {}),
      grid: { size: cell, ...scaleFields },
      ...(stagedPath ? {
        initialLevel: "defaultLevel0000",
        levels: [{ _id: "defaultLevel0000", name: candidate.title || "Map", background: { src: stagedPath } }],
      } : {}),
      flags: { [FLAG_SCOPE]: provenanceFlags(candidate) },
    };
  }
  const offset = grid.offset;
  const shift =
    offset && Number.isFinite(Number(offset.x)) && Number.isFinite(Number(offset.y))
      ? { offsetX: Number(offset.x), offsetY: Number(offset.y) }
      : {};
  const levelBackground = stagedPath ? { src: stagedPath, ...shift } : undefined;
  return {
    name: candidate.title,
    width,
    height,
    grid: { size: cell, ...scaleFields },
    initialLevel: stagedPath ? "defaultLevel0000" : undefined,
    levels: stagedPath
      ? [{ _id: "defaultLevel0000", name: candidate.title || "Map", background: levelBackground }]
      : undefined,
    flags: { [FLAG_SCOPE]: provenanceFlags(candidate) },
  };
}

/**
 * Grid to write on a scene that already exists.
 * Overwrite Foundry off: a Foundry grid that differs from AMBA is left alone.
 * On: AMBA's grid replaces it. A missing Foundry grid still receives AMBA's size.
 */
export function existingGridPatch(existing, candidate, { overwriteFoundry = false } = {}) {
  const patch = {};
  const desired = sceneCreatePayload(candidate).grid?.size;
  if (desired > 0) {
    const current = Number(existing?.grid?.size);
    if (current !== desired && (overwriteFoundry || !(current > 0))) patch["grid.size"] = desired;
  }
  Object.assign(patch, existingGridScalePatch(existing, candidate, { overwriteFoundry }));
  return patch;
}

/**
 * Grid distance/units on a scene that already exists. Same rule as grid size:
 * a distance the GM set in Foundry stays unless Overwrite Foundry is on.
 * A scene with no distance yet receives AMBA's scale.
 */
export function existingGridScalePatch(existing, candidate, { overwriteFoundry = false } = {}) {
  const measured = parseGridScale(candidate?.grid?.scale);
  if (!measured) return {};
  const currentDistance = Number(existing?.grid?.distance);
  const currentUnits = typeof existing?.grid?.units === "string" ? existing.grid.units : "";
  if (currentDistance === measured.distance && currentUnits === measured.units) return {};
  const hasDistance = currentDistance > 0;
  if (hasDistance && !overwriteFoundry) return {};
  return { "grid.distance": measured.distance, "grid.units": measured.units };
}

function packActorLevel(actor) {
  const value = actor?.system?.details?.level?.value;
  return typeof value === "number" ? value : null;
}

/**
 * Mirrors src/shared/wanderersGuideExport/encounterExport/scoreNameLevel.ts exactly.
 * The bridge is plain .mjs loaded by Foundry and cannot import the TS source, so keep
 * both in sync; ambaBridgeScorerParity.test.ts asserts parity.
 */
export const MIN_CREATURE_LOOKUP_SCORE = 30;

export function scoreNameLevel(candidate, query) {
  let score = 0;
  const candidateName = String(candidate.name ?? "").trim().toLowerCase();
  const queryName = String(query.name ?? "").trim().toLowerCase();
  if (candidateName === queryName) score += 100;
  else if (candidateName.startsWith(queryName)) score += 60;
  else if (candidateName.includes(queryName)) score += 30;
  if (query.level != null && candidate.level != null) {
    const diff = Math.abs(Number(candidate.level) - query.level);
    if (diff === 0) score += 50;
    else if (diff === 1) score += 20;
    else score -= diff * 10;
  }
  return score;
}

/** Keep in sync with src/shared/quantityNotation.ts stripEncounterCountFromName. */
export function stripEncounterCountFromName(name) {
  return String(name ?? "")
    .replace(/^\s*\d+\s*[xx*]\s*/i, "")
    .replace(/^\s*[xx]\s*\d+\s+/i, "")
    .replace(/\s+(?:[xx]|times)\s*\d+\s*$/i, "")
    .trim();
}

export function creatureActorName(candidate) {
  const raw = candidate?.pf2e?.searchHints?.name ?? candidate?.title ?? "";
  return stripEncounterCountFromName(raw) || String(raw).trim();
}

export function normalizeCreatureName(name) {
  return stripEncounterCountFromName(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function creatureNamesMatch(left, right) {
  const a = normalizeCreatureName(left);
  const b = normalizeCreatureName(right);
  return a.length > 0 && a === b;
}

const NON_IDENTITY_PARENTHETICAL = new Set(["melee", "ranged", "elite", "weak"]);

/** Keep this in parity with src/shared/vttPublish/lookupFoundryPack.ts. */
export function canonicalCreatureNames(name) {
  const source = stripEncounterCountFromName(name).trim();
  const raw = normalizeCreatureName(source);
  const out = [raw];
  const parenthetical = source.match(/^(.*) \(([^()]*)\)\s*$/);
  if (parenthetical && !NON_IDENTITY_PARENTHETICAL.has(parenthetical[2].trim().toLowerCase())) out.push(normalizeCreatureName(parenthetical[1]));
  const stem = out[out.length - 1];
  const adjustment = stem.match(/^(elite|weak) (.+)$/);
  if (adjustment) out.push(adjustment[2]);
  return [...new Set(out.filter(Boolean))];
}

export function lookupPackCreature(query, pack) {
  if (!pack?.length || !query?.name) return null;
  const queryNames = canonicalCreatureNames(query.name);
  const sameName = pack.filter((row) => canonicalCreatureNames(row.name).some((name) => queryNames.includes(name)));
  if (!sameName.length) return null;
  const scored = sameName
    .map((row) => ({
      row,
      score: scoreNameLevel(
        { ...row, name: canonicalCreatureNames(row.name).find((name) => queryNames.includes(name)) ?? row.name },
        { ...query, name: queryNames.find((name) => canonicalCreatureNames(row.name).includes(name)) ?? query.name },
      ),
    }))
    .filter((entry) => entry.score > 0 && (query.level == null || entry.row.level == null || Number(entry.row.level) === Number(query.level)))
    .sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || top.score < MIN_CREATURE_LOOKUP_SCORE) return null;
  // Distinct equally ranked variants are not a verified identity.
  const ambiguous = scored.some((entry) => entry.row.uuid !== top.row.uuid && entry.score === top.score);
  if (ambiguous && query.level != null) return null;
  return {
    uuid: top.row.uuid,
    name: top.row.name,
    score: top.score,
    nameOnly: query.level == null || top.row.level == null || ambiguous || !creatureNamesMatch(top.row.name, query.name),
  };
}

export function applyPackLookupToManifest(manifest, pack) {
  const candidates = manifest?.candidates ?? [];
  for (const candidate of candidates) {
    if (candidate.kind !== "creature" || candidate.status === "skipped-by-selection") continue;
    if (candidate.pf2e?.custom || candidate.pf2e?.compendiumOverride) continue;
    const query = candidate.pf2e?.searchHints;
    if (!query?.name) continue;
    const hit = lookupPackCreature(query, pack);
    if (!hit || hit.nameOnly) {
      if (candidate.pf2e?.packMatch || hit?.nameOnly) {
        const { compendiumUuid, packMatch, ...rest } = candidate.pf2e ?? {};
        candidate.pf2e = rest;
        candidate.status = "requires-review";
        candidate.reason = "No verified pack creature identity; review before use.";
      }
      continue;
    }
    candidate.pf2e = {
      ...candidate.pf2e,
      compendiumUuid: hit.uuid,
      packMatch: { uuid: hit.uuid, name: hit.name, score: hit.score },
    };
    candidate.status = hit.nameOnly ? "requires-review" : "native";
  }
  return manifest;
}

/** Build a PF2e NPC pack index with level so same-name variants don't tie. */
export async function indexPf2eNpcPacks(gameLike) {
  if (globalThis.game?.user && globalThis.game.user.isGM === false) throw new Error("Only a GM can index AMBA compendium packs");
  const packs = gameLike?.packs ?? [];
  const rows = [];
  for (const pack of packs) {
    if (pack.documentName && pack.documentName !== "Actor") continue;
    const docs =
      typeof pack.getIndex === "function"
        ? await pack.getIndex({ fields: ["system.details.level.value"] })
        : pack.index ?? pack.contents ?? [];
    for (const doc of docs) {
      if (doc.type && doc.type !== "npc") continue;
      const uuid = doc.uuid ?? (pack.collection ? `${pack.collection}.${doc._id ?? doc.id}` : doc.id);
      if (!uuid || !doc.name) continue;
      rows.push({ name: doc.name, level: packActorLevel(doc), uuid });
    }
  }
  return rows;
}

/**
 * PF2e hazard pack index, kept apart from the NPC index so a hazard never receives an
 * NPC UUID (or the reverse) on a shared name.
 */
export async function indexPf2eHazardPacks(gameLike) {
  if (globalThis.game?.user && globalThis.game.user.isGM === false) throw new Error("Only a GM can index AMBA compendium packs");
  const rows = [];
  for (const pack of gameLike?.packs ?? []) {
    if (pack.documentName && pack.documentName !== "Actor") continue;
    const docs =
      typeof pack.getIndex === "function"
        ? await pack.getIndex({ fields: ["type", "system.details.level.value"] })
        : pack.index ?? pack.contents ?? [];
    for (const doc of docs) {
      if (doc.type !== "hazard") continue;
      const uuid = doc.uuid ?? (pack.collection ? `${pack.collection}.${doc._id ?? doc.id}` : doc.id);
      if (!uuid || !doc.name) continue;
      rows.push({ name: doc.name, level: packActorLevel(doc), uuid, type: "hazard" });
    }
  }
  return rows;
}

/**
 * Same conservative name + verified level rule as creatures, against the hazard index only.
 * A miss keeps the stats fallback. A name-only or ambiguous hit attaches nothing.
 */
export function applyHazardPackLookupToManifest(manifest, hazardPack) {
  const rows = (hazardPack ?? []).filter((row) => row.type == null || row.type === "hazard");
  for (const candidate of manifest?.candidates ?? []) {
    if (candidate.kind !== "hazard" || candidate.status === "skipped-by-selection") continue;
    if (candidate.pf2e?.custom || candidate.pf2e?.compendiumOverride) continue;
    const query = candidate.pf2e?.searchHints;
    if (!query?.name) continue;
    const hit = lookupPackCreature(query, rows);
    if (!hit || hit.nameOnly) continue;
    candidate.pf2e = {
      ...candidate.pf2e,
      compendiumUuid: hit.uuid,
      packMatch: { uuid: hit.uuid, name: hit.name, score: hit.score },
    };
    candidate.status = "native";
    candidate.reason = "Resolved to an installed PF2e hazard compendium entry by name and level.";
  }
  return manifest;
}

export async function indexPf2eItemPacks(gameLike) {
  const rows = [];
  for (const pack of gameLike?.packs ?? []) {
    if (pack.documentName && pack.documentName !== "Item") continue;
    const docs = typeof pack.getIndex === "function"
      ? await pack.getIndex({ fields: ["type", "system.level.value", "system.slug"] })
      : pack.index ?? pack.contents ?? [];
    for (const doc of docs) {
      const id = doc._id ?? doc.id;
      const uuid = doc.uuid ?? (pack.collection && id ? `Compendium.${pack.collection}.Item.${id}` : undefined);
      if (!uuid || !doc.name) continue;
      const level = doc.system?.level?.value ?? doc["system.level.value"] ?? doc.level ?? null;
      const slug = doc.system?.slug ?? doc["system.slug"] ?? String(doc.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      rows.push({ name: doc.name, type: doc.type, level, uuid, pack: pack.collection, slug });
    }
  }
  return rows;
}

export function lookupPackItem(query, pack) {
  const normalized = String(query?.name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const sameName = (pack ?? []).filter((row) => String(row.name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim() === normalized);
  if (!sameName.length) return null;
  const scored = sameName.filter((row) =>
    (query.type == null || row.type == null || query.type === row.type) &&
    (query.level == null || row.level == null || Number(query.level) === Number(row.level))
  ).map((row) => {
    let score = 100;
    const typeOnly = query.type == null || row.type == null;
    const nameOnly = query.level == null || row.level == null;
    if (query.type != null && row.type != null) score += query.type === row.type ? 30 : -40;
    if (query.level != null && row.level != null) score += Math.abs(Number(row.level) - Number(query.level)) === 0 ? 30 : -Math.abs(Number(row.level) - Number(query.level)) * 20;
    return { row, score, nameOnly, typeOnly };
  }).filter((entry) => entry.score >= 100).sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top || scored.some((entry) => entry.row.uuid !== top.row.uuid && entry.score === top.score)) return null;
  return { uuid: top.row.uuid, name: top.row.name, score: top.score, nameOnly: top.nameOnly, typeOnly: top.typeOnly };
}

export function noteCreatePayload(candidate, sceneWidth, sceneHeight) {
  return {
    text: candidate.title,
    x: Math.round((candidate.placement?.x ?? 0.5) * sceneWidth),
    y: Math.round((candidate.placement?.y ?? 0.5) * sceneHeight),
    flags: { [FLAG_SCOPE]: provenanceFlags(candidate) },
  };
}

export function findDocumentByUpsertKey(documents, candidate) {
  const key = upsertKey(candidate);
  if (!key || !Array.isArray(documents)) return undefined;
  return documents.find((doc) => {
    const flags = doc?.flags?.[FLAG_SCOPE] ?? {};
    if (flags.artifactId === key || flags.sourceObjectId === key || flags.ambaId === candidate.ambaId) return true;
    // Older AMBA item publishes stored identity under flags.amba, not amba-bridge.
    const legacy = doc?.flags?.amba ?? {};
    return legacy.artifactId === key || legacy.ambaId === candidate.ambaId || legacy.sourceObjectId === key;
  });
}

/**
 * Identity of the creature stat block, shared by every copy in an encounter.
 * PF2's monster id when we have one, otherwise the compendium UUID.
 * Display names are not an identity.
 */
export function creatureActorKey(candidate) {
  const monsterId = Number(candidate?.pf2e?.monsterId);
  if (Number.isFinite(monsterId) && monsterId !== 0) return `pf2:${monsterId}`;
  const uuid = candidate?.pf2e?.compendiumUuid;
  if (typeof uuid === "string" && uuid.trim()) return `pack:${uuid.trim()}`;
  return undefined;
}

export function actorMatchesCreatureKey(doc, key) {
  if (!key) return false;
  const flags = doc?.flags?.[FLAG_SCOPE] ?? {};
  if (flags.actorKey === key) return true;
  if (flags.foundryActorId && flags.actorKey === key) return true;
  if (key.startsWith("pf2:") && flags.monsterId != null && `pf2:${Number(flags.monsterId)}` === key) return true;
  if (key.startsWith("pack:") && flags.compendiumUuid && `pack:${flags.compendiumUuid}` === key) return true;
  return false;
}

function documentFolderId(doc) {
  const current = doc?.folder;
  if (current == null || current === "") return undefined;
  return typeof current === "string" ? current : current.id;
}

/**
 * Match a world actor by this placement's artifact id, then by the creature's stable id
 * (PF2 monster id or compendium UUID) inside this encounter folder.
 * An actor filed under a different encounter keeps its own copy.
 */
export function findActorForCandidate(documents, candidate, folderId) {
  const byArtifact = findDocumentByUpsertKey(documents, candidate);
  if (byArtifact) return byArtifact;
  const key = creatureActorKey(candidate);
  if (!key || !Array.isArray(documents)) return undefined;
  const matches = documents.filter((doc) => actorMatchesCreatureKey(doc, key));
  if (!folderId) return matches[0];
  return (
    matches.find((doc) => documentFolderId(doc) === folderId) ??
    matches.find((doc) => !documentFolderId(doc))
  );
}

export function tokenAlreadyPublished(tokens, candidate) {
  return Boolean(findDocumentByUpsertKey(tokens, candidate));
}

export function shouldResetTokenPosition(token) {
  return !token?.flags?.[FLAG_SCOPE]?.gmMoved;
}

export function shouldTouchCombat(combat) {
  if (!combat) return false;
  return combat.started !== true && combat.active !== true;
}

export function deletionsNeedApproval(pendingDeletes, approved) {
  return Array.isArray(pendingDeletes) && pendingDeletes.length > 0 && approved !== true;
}

/** Foundry token and portrait FilePath fields. Non-image suffixes fail document create. */
const TOKEN_IMAGE = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|apng)$/i;

export function foundryTokenSrc(src) {
  if (typeof src !== "string" || !src.trim()) return undefined;
  const path = src.split("?")[0].split("#")[0];
  if (!TOKEN_IMAGE.test(path)) return undefined;
  return src;
}

export function monsterIdFromMediaUrl(url) {
  const value = String(url ?? "");
  const user = value.match(/\/api\/user-monsters\/(\d+)/i);
  if (user) {
    const id = -Number(user[1]);
    return id === 0 ? null : id;
  }
  const canon = value.match(/\/api\/monsters\/(\d+)/i);
  if (canon) {
    const id = Number(canon[1]);
    return id === 0 ? null : id;
  }
  return null;
}

export function pf2eNpcSystem(candidate) {
  const stats = candidate.pf2e?.stats ?? {};
  const level = stats.level ?? candidate.pf2e?.searchHints?.level ?? 0;
  const system = {
    details: { level: { value: Number.isFinite(Number(level)) ? Number(level) : 0 } },
    attributes: {},
    saves: {},
    abilities: {},
    skills: {},
  };
  if (stats.hp != null) {
    system.attributes.hp = { value: stats.hp, max: stats.hp };
  }
  if (stats.ac != null) {
    system.attributes.ac = { value: stats.ac };
  }
  if (stats.perception != null) {
    system.perception = { mod: stats.perception };
  }
  if (stats.speed?.value != null) {
    const otherSpeeds = Object.entries(stats.speed.other ?? {}).map(([type, value]) => ({
      type,
      value,
    }));
    system.attributes.speed = {
      value: stats.speed.value,
      ...(otherSpeeds.length ? { otherSpeeds } : {}),
    };
  }
  const attrs = stats.attributes ?? {};
  for (const key of ["str", "dex", "con", "int", "wis", "cha"]) {
    if (attrs[key] != null) system.abilities[key] = { mod: attrs[key] };
  }
  for (const skill of stats.skills ?? []) {
    const slug = String(skill.name ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    if (!slug || skill.bonus == null) continue;
    // PF2e NPC skills use `base` as the printed total modifier.
    system.skills[slug] = { base: skill.bonus };
  }
  const saves = stats.saves ?? {};
  if (saves.fort != null) system.saves.fortitude = { value: saves.fort };
  if (saves.reflex != null) system.saves.reflex = { value: saves.reflex };
  if (saves.will != null) system.saves.will = { value: saves.will };
  return system;
}

export function strikeItems(candidate) {
  const strikes = candidate.pf2e?.stats?.strikes;
  if (!Array.isArray(strikes)) return [];
  return strikes.map((strike, index) => {
    const system = {};
    if (strike.bonus != null) system.bonus = { value: Number(strike.bonus) };
    if (strike.damage) {
      system.damageRolls = {
        damage: {
          damage: strike.damage,
          ...(strike.damageType ? { damageType: strike.damageType } : {}),
        },
      };
    }
    if (Array.isArray(strike.traits) && strike.traits.length) {
      system.traits = { value: strike.traits };
    }
    return {
      name: strike.name ?? `Strike ${index + 1}`,
      type: "melee",
      system,
    };
  });
}

/**
 * Pack UUID import when present; otherwise a PF2e NPC/Hazard sheet from typed stats.
 * Never returns a name-only stub when stats or a UUID exist.
 */
export function npcCreatePayload(candidate) {
  const type = candidate.actorType ?? "npc";
  const name = creatureActorName(candidate);
  const flags = { [FLAG_SCOPE]: provenanceFlags(candidate) };
  const tokenSrc = foundryTokenSrc(candidate.media?.url);
  const prototypeToken = {
    name,
    ...(tokenSrc ? { texture: { src: tokenSrc } } : {}),
  };
  const uuid = candidate.pf2e?.compendiumUuid;
  if (uuid) {
    return {
      name,
      type,
      flags,
      prototypeToken,
      pf2e: { compendiumUuid: uuid },
    };
  }
  return {
    name,
    type,
    flags,
    ...(tokenSrc ? { img: tokenSrc } : {}),
    prototypeToken,
    system: pf2eNpcSystem(candidate),
    items: strikeItems(candidate),
  };
}

/** Item and journal image FilePath fields use the same image-extension allowlist as tokens (Foundry 14.371). */
export function foundryImageSrc(src) {
  return foundryTokenSrc(src);
}

/** AMBA expresses Bulk as a display label; PF2e stores it as a number. */
export function pf2eBulkValue(raw) {
  if (raw == null) return undefined;
  const text = String(raw).trim();
  if (/^(?:-|-|-)$/.test(text)) return 0;
  if (/^l$/i.test(text)) return 0.1;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return undefined;
}

/** Highest explicit progression row at or below the item level. Incomplete rows are ignored. */
export function runeRanksForLevel(level, rows) {
  if (!Number.isInteger(level) || !Array.isArray(rows)) return null;
  let best = null;
  for (const row of rows) {
    if (!row || !Number.isInteger(row.level) || row.level > level) continue;
    if (!best || row.level >= best.level) best = row;
  }
  if (!best) return null;
  const runes = {};
  for (const key of ["potency", "striking"]) {
    const rank = best[key];
    if (Number.isInteger(rank) && rank >= 0 && rank <= 3) runes[key] = rank;
  }
  return Object.keys(runes).length ? runes : null;
}

/** Never lower a potency or striking rank already on a published weapon. */
export function keepHigherRuneRanks(authored, existing) {
  if (!authored) return undefined;
  const out = { ...authored };
  for (const key of ["potency", "striking"]) {
    const current = existing?.[key];
    if (Number.isInteger(current) && current > (out[key] ?? -1)) out[key] = current;
  }
  return out;
}

const ACTIVATION_SAVES = new Set(["fortitude", "reflex", "will"]);

/** Check links for explicit activation saves or skills. Does not apply conditions. */
export function appendActivationChecks(description, activations) {
  const lines = [];
  for (const row of activations ?? []) {
    const name = String(row?.name ?? "").replace(/[<>&]/g, "");
    if (!name) continue;
    const save = row.save;
    const check = row.check;
    let markup = "";
    if (ACTIVATION_SAVES.has(save?.type) && Number.isInteger(save.dc)) {
      const basic = save.basic === true ? "|basic" : "";
      markup = `@Check[type:${save.type}|dc:${save.dc}${basic}]{${save.type} save}`;
    } else if (/^[a-z][a-z0-9-]{0,32}$/.test(check?.type ?? "") && Number.isInteger(check.dc)) {
      markup = `@Check[type:${check.type}|dc:${check.dc}]{${check.type} check}`;
    }
    if (!markup || description.includes(markup)) continue;
    lines.push(`<p><strong>${name}</strong> ${markup}</p>`);
  }
  return lines.length ? `${description}${lines.join("")}` : description;
}

function weaponDamage(raw) {
  const match = String(raw ?? "").trim().match(/^(\d+)d(\d+)\s+([a-z-]+)$/i);
  if (!match) return null;
  return { dice: Number(match[1]), die: `d${match[2]}`, damageType: match[3].toLowerCase() };
}

export function itemCreatePayload(candidate, stagedPath) {
  const item = candidate?.pf2e?.item ?? {};
  const type = item.type || "equipment";
  if (candidate.pf2e?.standaloneRule) {
    const rule = candidate.pf2e.standaloneRule;
    if (rule.kind !== type) throw new Error("Standalone rule type mismatch");
    if (rule.custom && !validStandaloneRuleSystem(rule, item.level)) throw new Error("Custom standalone rule needs matching Foundry Item JSON");
    const system = rule.custom ? JSON.parse(JSON.stringify(rule.sourceSystem)) : {};
    if (rule.custom && typeof item.description === "string") system.description.value = item.description;
    const img = foundryImageSrc(stagedPath) ?? foundryImageSrc(candidate.media?.url);
    return { name: candidate.title, type, ...(img ? { img } : {}), system, flags: { [FLAG_SCOPE]: provenanceFlags(candidate) } };
  }
  const traits = Array.isArray(item.traits) ? { value: item.traits, ...(item.rarity ? { rarity: item.rarity } : {}) } : item.rarity ? { value: [], rarity: item.rarity } : null;
  const bulk = pf2eBulkValue(item.bulk);
  const damage = type === "weapon" && item.damage ? weaponDamage(item.damage) : null;
  // Foundry PF2e derives attack and extra weapon dice from fundamental rune ranks.
  // Keep the authored base damage dice unchanged and never infer runes from prose.
  const runes = type === "weapon" && !item.runes ? runeRanksForLevel(Number(item.level), item.runeProgression) ?? {} : {};
  if (type === "weapon" && item.runes && typeof item.runes === "object" && !Array.isArray(item.runes)) {
    for (const key of ["potency", "striking"]) {
      const rank = item.runes[key];
      if (Number.isInteger(rank) && rank >= 0 && rank <= 3) runes[key] = rank;
    }
  }
  const description = appendActivationChecks(typeof item.description === "string" ? item.description : "", item.activations);
  const system = {
    description: { value: description },
    ...(item.level != null ? { level: { value: Number(item.level) || 0 } } : {}),
    ...(traits ? { traits } : {}),
    ...(item.price ? { price: { value: item.price } } : {}),
    ...(item.usage ? { usage: { value: item.usage } } : {}),
    ...(bulk !== undefined ? { bulk: { value: bulk } } : {}),
    ...(item.quantity != null ? { quantity: Number(item.quantity) || 1 } : {}),
    ...(type === "consumable" ? { category: "other", uses: { value: 1, max: 1, autoDestroy: true } } : {}),
    ...(damage ? { damage } : {}),
    ...(Object.keys(runes).length ? { runes } : {}),
    ...(type === "weapon" && ["simple", "martial", "advanced", "unarmed"].includes(item.weaponCategory) ? { category: item.weaponCategory } : {}),
    ...(type === "weapon" && /^[a-z][a-z0-9-]{0,32}$/.test(item.group ?? "") ? { group: item.group } : {}),
    ...(type === "weapon" && /^[a-z][a-z0-9-]{0,32}$/.test(item.baseItem ?? "") ? { baseItem: item.baseItem } : {}),
  };
  const img = foundryImageSrc(stagedPath) ?? foundryImageSrc(candidate.media?.url);
  return { name: candidate.title, type, ...(img ? { img } : {}), system, flags: { [FLAG_SCOPE]: provenanceFlags(candidate) } };
}

export function validStandaloneRuleSystem(rule, level) {
  return Boolean(["spell", "feat"].includes(rule?.kind) && rule?.sourceSystem && typeof rule.sourceSystem === "object" && !Array.isArray(rule.sourceSystem) &&
    Number.isInteger(level) && level >= (rule.kind === "spell" ? 1 : 0) && level <= (rule.kind === "spell" ? 10 : 30) &&
    rule.sourceSystem.level?.value === level && typeof rule.sourceSystem.description?.value === "string" &&
    rule.sourceSystem.description.value.trim());
}

export async function resolveStandaloneRuleCandidate(candidate, gameLike, itemPack) {
  const rule = candidate.pf2e?.standaloneRule;
  if (!rule || candidate.status === "skipped-by-selection") return;
  const item = candidate.pf2e.item ?? {};
  const { compendiumUuid: _old, packMatch: _match, ...rest } = candidate.pf2e;
  candidate.pf2e = rest;
  if (!["spell", "feat"].includes(rule.kind) || item.type !== rule.kind || !Number.isInteger(item.level) || item.level < (rule.kind === "spell" ? 1 : 0) || item.level > (rule.kind === "spell" ? 10 : 30) || !normalizeItemName(candidate.title)) {
    candidate.status = "requires-review";
    candidate.reason = "Standalone rule requires a valid name, type and rank/level.";
    return;
  }
  if (rule.custom) {
    candidate.status = validStandaloneRuleSystem(rule, item.level) ? "partial" : "requires-review";
    return;
  }
  let doc;
  try {
    const matches = (itemPack ?? await indexPf2eItemPacks(gameLike)).filter(row =>
      /^Compendium\.pf2e\.[^.]+\.Item\.[^.]+$/.test(row.uuid ?? "") &&
      row.type === rule.kind && row.level === item.level &&
      normalizeItemName(row.name) === normalizeItemName(candidate.title));
    const unique = [...new Map(matches.map(row => [row.uuid, row])).values()];
    const hit = unique.length === 1 ? unique[0] : undefined;
    const pack = hit && Array.from(gameLike?.packs ?? []).find(p => hit.uuid.startsWith("Compendium." + p.collection + ".Item."));
    doc = pack && await pack.getDocument(hit.uuid.split(".").at(-1));
    if (!doc || doc.uuid !== hit?.uuid || (doc.documentName && doc.documentName !== "Item") ||
        doc.type !== rule.kind || doc.system?.level?.value !== item.level ||
        normalizeItemName(doc.name) !== normalizeItemName(candidate.title)) throw new Error("No unique exact installed rule");
  } catch {
    candidate.status = "requires-review";
    candidate.reason = "No unique verified installed standalone " + rule.kind + " match; preserve rules for review, never fabricate an Item.";
    return;
  }
  candidate.pf2e.compendiumUuid = doc.uuid;
  candidate.pf2e.packMatch = { uuid: doc.uuid, name: doc.name, score: 100 };
  candidate.status = "native";
  candidate.reason = "Verified standalone " + rule.kind + " compendium document by type and rank/level.";
}

export async function preparePublishJob(baseUrl, jobId, token, gameLike = globalThis.game) {
  const job = await pickupPublishJob(baseUrl, jobId, token, gameLike);
  // A collect-positions job only reads tokens back; it needs no pack lookup.
  if (job?.manifest && job.kind !== "collect-positions") {
    const voice = job.manifest.narrationVoiceDefaults;
    if ((voice?.gender === "male" || voice?.gender === "female") &&
        ["us", "british", "australian"].includes(voice?.accent) &&
        typeof gameLike?.settings?.set === "function") {
      await gameLike.settings.set("amba-bridge", "narrationDefaultGender", voice.gender);
      await gameLike.settings.set("amba-bridge", "narrationDefaultAccent", voice.accent);
    }
    const pack = await indexPf2eNpcPacks(gameLike);
    applyPackLookupToManifest(job.manifest, pack);
    if ((job.manifest.candidates ?? []).some((candidate) => candidate.kind === "hazard")) {
      applyHazardPackLookupToManifest(job.manifest, await indexPf2eHazardPacks(gameLike));
    }
    const itemPack = await indexPf2eItemPacks(gameLike);
    const itemCandidates = (job.manifest.candidates ?? []).filter((row) =>
      row.kind === "item" && row.pf2e?.item && !String(row.reason ?? "").includes("excluded by category filter"));
    for (const candidate of job.manifest.candidates ?? []) {
      if (candidate.kind === "loot") {
        resolveLootCandidate(candidate, itemPack, itemCandidates);
        continue;
      }
      if (candidate.kind === "treasure") {
        resolveCatalogTreasureCandidate(candidate, itemPack);
        continue;
      }
      if (candidate.kind !== "item" || candidate.status === "skipped-by-selection") continue;
      if (candidate.pf2e?.standaloneRule) {
        await resolveStandaloneRuleCandidate(candidate, gameLike, itemPack);
        continue;
      }
      if (candidate.pf2e?.nativeSpellItem) {
        const resolved = resolveLootCandidate({ kind: "loot", status: "partial", loot: { items: [candidate.pf2e.nativeSpellItem] } }, itemPack, []);
        candidate.pf2e.nativeSpellItem = resolved.loot.items[0];
        if (resolved.status === "native") {
          candidate.status = "native";
          candidate.reason = "Verified native spell consumable template and spell.";
        } else {
          candidate.status = "requires-review";
          candidate.foundryDocument = "JournalEntry";
          candidate.reason = "Missing or ambiguous spell consumable sources; no fake item created.";
        }
        continue;
      }
      // Authored custom items keep their parsed fields; never replace them with a same-name pack item.
      if (candidate.pf2e?.customParser === "aon-item" || candidate.pf2e?.customParser === "simple-item") continue;
      const hit = lookupPackItem({ name: candidate.title, type: candidate.pf2e?.item?.type, level: candidate.pf2e?.item?.level }, itemPack);
      if (!hit || hit.nameOnly || hit.typeOnly) {
        if (candidate.pf2e?.packMatch || hit) {
          const { compendiumUuid, packMatch, ...rest } = candidate.pf2e ?? {};
          candidate.pf2e = rest;
          candidate.status = "requires-review";
          candidate.reason = "No verified pack item identity; review before use.";
        }
        continue;
      }
      candidate.pf2e = { ...(candidate.pf2e ?? {}), compendiumUuid: hit.uuid, packMatch: { uuid: hit.uuid, name: hit.name, score: hit.score } };
      candidate.status = hit.nameOnly || hit.typeOnly ? "requires-review" : "native";
      candidate.reason = hit.nameOnly || hit.typeOnly ? "Matched PF2e Item by name with incomplete type/level evidence; review before use." : "Resolved to an installed PF2e Item compendium UUID.";
    }
  }
  return job;
}

// Loot actors accept physical items only. A kit is not physical; Foundry rejects it
// with "Kit items cannot be added to this actor." Ammunition is physical and uses type ammo.
const CATALOG_ITEM_TYPES = ["weapon", "armor", "equipment", "consumable", "treasure", "backpack", "shield", "ammo"];

function normalizeItemName(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** One exact name + exact level physical Item in the installed packs, else null. */
export function exactCatalogItemMatch(name, level, itemPack) {
  if (!String(name ?? "").trim() || !Number.isInteger(level)) return null;
  const matches = (itemPack ?? []).filter((row) =>
    typeof row.uuid === "string" && row.uuid.trim() && normalizeItemName(row.name) === normalizeItemName(name) &&
    row.level != null && row.level !== "" && CATALOG_ITEM_TYPES.includes(row.type) && Number(row.level) === Number(level));
  const distinct = [...new Map(matches.map((row) => [row.uuid, row])).values()];
  return distinct.length === 1 ? distinct[0] : null;
}

const LOOT_GRADES = ["minor", "lesser", "moderate", "greater", "major", "true", "least"];
const LOOT_CONSUMABLE_FAMILIES = [
  { match: /^(?:elixir of life|life elixir)$/i, packBase: "Elixir of Life", defaultGrade: "minor", levels: { minor: 1, lesser: 5, moderate: 9, greater: 13, major: 15, true: 19 } },
  { match: /^antidote$/i, packBase: "Antidote", defaultGrade: "lesser", levels: { lesser: 1, moderate: 6, greater: 10, major: 14 } },
  { match: /^cheetah'?s elixir$/i, packBase: "Cheetah's Elixir", defaultGrade: "lesser", levels: { lesser: 1, moderate: 5, greater: 9 } },
  { match: /^(?:healing potion|potion of healing)$/i, packBase: "Healing Potion", defaultGrade: "minor", levels: { minor: 1, lesser: 3, moderate: 6, greater: 12, major: 18, true: 20 } },
  { match: /^alchemist['\u2019]s fire$/i, packBase: "Alchemist's Fire", defaultGrade: "lesser", levels: { lesser: 1, moderate: 3, greater: 11, major: 17 } },
  { match: /^acid flask$/i, packBase: "Acid Flask", defaultGrade: "lesser", levels: { lesser: 1, moderate: 3, greater: 11, major: 17 } },
];

const LOOT_WORD_QUANTITIES = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function titleGrade(grade) {
  return String(grade).charAt(0).toUpperCase() + String(grade).slice(1).toLowerCase();
}

function consumableFamily(base) {
  return LOOT_CONSUMABLE_FAMILIES.find((family) => family.match.test(String(base ?? "").trim()));
}

function gradeForLevel(levels, level) {
  if (level == null || level === "") return undefined;
  return Object.entries(levels).find(([, value]) => value === Number(level))?.[0];
}

function lootOrdinal(rank) {
  const n = Number(rank);
  const suffix = n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

function normalizeLootItemLabel(name) {
  let trimmed = String(name ?? "")
    .replace(/[\u00a0\u2000-\u200d\u202f\u205f\u3000]/g, " ")
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:]+$/g, "")
    .trim();
  trimmed = trimmed.replace(/(\S)\(/g, "$1 (");
  trimmed = trimmed.replace(/\(\s*([^)]*?)\s*\)/g, "($1)");
  return trimmed.replace(/\s+\((?:common|uncommon|rare|unique)\)$/i, "").trim();
}

function lootAdventureName(name) {
  let trimmed = normalizeLootItemLabel(name).replace(/\s*\(legacy\)\s*$/i, "").replace(/:+\s*$/, "").trim();
  const priced = /^(.+?)\s+[---]\s+\d+\s*(?:gp|sp|cp)\s*$/i.exec(trimmed);
  if (priced) trimmed = priced[1].trim();
  const qtyTimes = /^(\d+)\s*[xx]\s+(.+)$/i.exec(trimmed);
  if (qtyTimes && Number(qtyTimes[1]) > 0) return qtyTimes[2].trim();
  const qtyWords = /^(\d+)\s+([A-Za-z].+)$/.exec(trimmed);
  if (qtyWords && Number(qtyWords[1]) > 0) return qtyWords[2].trim();
  const qtyNamed = /^(one|two|three|four|five|six|seven|eight|nine|ten)\s+([A-Za-z].+)$/i.exec(trimmed);
  if (qtyNamed && LOOT_WORD_QUANTITIES[qtyNamed[1].toLowerCase()]) return qtyNamed[2].trim();
  const article = /^(?:a|an)\s+([A-Za-z].+)$/i.exec(trimmed);
  if (article) return article[1].trim();
  return trimmed;
}

function resilientLootPackName(name) {
  const match = String(name ?? "").match(/^(?:\+(\d+)\s+)?(?:(greater|major)\s+)?resilient(?:\s+armor)?(?:\s+runes?)?$/i);
  if (!match) return undefined;
  const bonus = match[1] ? Number(match[1]) : undefined;
  if (bonus != null && (!Number.isInteger(bonus) || bonus < 1 || bonus > 3)) return undefined;
  if (bonus === 3 || match[2]?.toLowerCase() === "major") return "Resilient (Major)";
  if (bonus === 2 || match[2]?.toLowerCase() === "greater") return "Resilient (Greater)";
  return "Resilient";
}

function canonicalLootPackName(name, level) {
  const trimmed = lootAdventureName(name)
    .replace(/\bhealing potions\b/i, "healing potion")
    .replace(/\bpotions of healing\b/i, "potion of healing");
  if (!trimmed) return trimmed;
  const magicScroll = trimmed.match(/^Magic Scroll\s+\((\d+)(?:st|nd|rd|th)-rank Spell\)$/i)
    ?? trimmed.match(/^Magic Scroll\s+\(Rank\s+(\d+)\)$/i)
    ?? trimmed.match(/^Magic Scroll\s+\((\d+)(?:st|nd|rd|th)\s+rank Spell\)$/i);
  if (magicScroll) return `Scroll of ${lootOrdinal(magicScroll[1])}-rank Spell`;
  const scrollRank = trimmed.match(/^Scroll of (\d+)(?:st|nd|rd|th) rank Spell$/i);
  if (scrollRank) return `Scroll of ${lootOrdinal(scrollRank[1])}-rank Spell`;
  const mushroom = trimmed.match(/^(Bigger|Smaller|Spicier|Cannier|Sweeter|Wild)\s+Magic Mushroom$/i);
  if (mushroom) return `Magic Mushroom (${titleGrade(mushroom[1])})`;
  if (/^Rope\s+\(\d+\s*(?:feet|foot|ft\.?)\)$/i.test(trimmed)) return "Rope";
  const ammoBundle = trimmed.match(/^(Arrows|Bolts)\s+\(\d+\)$/i);
  if (ammoBundle) return titleGrade(ammoBundle[1]);
  if (/^chain\s*mail$/i.test(trimmed)) return "Chain Mail";
  if (/^everburning torch$/i.test(trimmed)) return "Everlight Crystal";
  if (/^formula book$/i.test(trimmed)) return "Formula Book (Blank)";
  if (/^spellbook$/i.test(trimmed)) return "Spellbook (Blank)";
  if (/^studded leather(?: armor)?$/i.test(trimmed)) return "Studded Leather Armor";
  if (/^(?:climber['\u2019]s kit|climbing kit)$/i.test(trimmed)) return "Climbing Kit";
  if (/^repair kit$/i.test(trimmed)) return "Repair Toolkit";
  if (/^dueling sword$/i.test(trimmed)) return "Aldori Dueling Sword";
  if (/^returning(?:\s+runes?)?$/i.test(trimmed)) return "Returning";
  const flaming = trimmed.match(/^(?:(greater)\s+)?flaming(?:\s+runes?)?$/i);
  if (flaming) return flaming[1] ? "Flaming (Greater)" : "Flaming";
  const healerTools = trimmed.match(/^healer['\u2019]s tools(?:\s+\((expanded)\))?$/i);
  if (healerTools) return healerTools[1] ? "Healer's Toolkit (Expanded)" : "Healer's Toolkit";
  if (/^thieves['\u2019]? tools$/i.test(trimmed)) return "Thieves' Toolkit";
  if (/^alchemist['\u2019]s tools$/i.test(trimmed)) return "Alchemist's Toolkit";
  const armor = trimmed.match(/^\+(\d+)\s+Armor Potency(?:\s+runes?)?$/i)
    ?? trimmed.match(/^Armor Potency \(\+(\d+)\)(?:\s+runes?)?$/i);
  if (armor) return `Armor Potency (+${armor[1]})`;
  const weaponPotency = trimmed.match(/^\+(\d+)\s+Weapon Potency(?:\s+runes?)?$/i)
    ?? trimmed.match(/^Weapon Potency\s+\(?\+?(\d+)\)?(?:\s+runes?)?$/i);
  if (weaponPotency) return `Weapon Potency (+${weaponPotency[1]})`;
  const resilient = resilientLootPackName(trimmed);
  if (resilient) return resilient;
  const striking = trimmed.match(/^(?:(greater|major)\s+)?striking(?:\s+runes?)?$/i);
  if (striking) return striking[1] ? `Striking (${titleGrade(striking[1])})` : "Striking";
  if (/^ghost touch(?:\s+runes?)?$/i.test(trimmed)) return "Ghost Touch";
  if (/^called(?:\s+\(accessory runes?\))?(?:\s+runes?)?$/i.test(trimmed)) return "Called";
  const parenthetical = trimmed.match(new RegExp(`^(.+?)\\s+\\((${LOOT_GRADES.join("|")})\\)$`, "i"));
  if (parenthetical) {
    const family = consumableFamily(parenthetical[1]);
    if (!family) return trimmed;
    const grade = gradeForLevel(family.levels, level) ?? parenthetical[2].toLowerCase();
    return `${family.packBase} (${titleGrade(grade)})`;
  }
  const prefixed = trimmed.match(new RegExp(`^(${LOOT_GRADES.join("|")})\\s+(.+)$`, "i"));
  if (prefixed) {
    const family = consumableFamily(prefixed[2]);
    if (!family) return trimmed;
    const grade = gradeForLevel(family.levels, level) ?? prefixed[1].toLowerCase();
    return `${family.packBase} (${titleGrade(grade)})`;
  }
  const family = consumableFamily(trimmed);
  if (!family) return trimmed;
  const grade = gradeForLevel(family.levels, level) ?? family.defaultGrade;
  return `${family.packBase} (${titleGrade(grade)})`;
}

function lootPackSearchNames(row) {
  const names = [row?.name];
  const canonical = canonicalLootPackName(row?.name, row?.level);
  if (canonical) names.push(canonical);
  const rune = String(row?.name ?? "").trim().match(/^\+(\d+)\s+(?:(greater|major)\s+)?striking(?:\s+weapon)?(?:\s+rune)?s?$/i);
  if (rune) {
    names.push(`Weapon Potency (+${rune[1]})`);
    names.push(rune[2] ? `Striking (${titleGrade(rune[2])})` : "Striking");
  }
  for (const name of [...names]) {
    const feather = String(name ?? "").trim();
    if (/^Feather Token \([^)]+\)$/i.test(feather) && !/\(Ammunition\)$/i.test(feather)) {
      names.push(`${feather} (Ammunition)`);
    }
  }
  return [...new Set(names.filter((name) => String(name ?? "").trim()))];
}

function exactShopItemMatch(row, itemPack) {
  const rows = itemPack ?? [];
  const physical = (item) => item && CATALOG_ITEM_TYPES.includes(item.type);
  if (row?.compendiumUuid) {
    const direct = rows.find((item) => item.uuid === row.compendiumUuid &&
      physical(item) &&
      normalizeItemName(item.name) === normalizeItemName(row.name) &&
      (row.level == null || item.level == null || Number(item.level) === Number(row.level)));
    if (direct) return direct;
  }
  if (row?.pack && row?.slug) {
    const linked = rows.find((item) => item.pack === row.pack && item.slug === row.slug);
    if (linked && physical(linked) && normalizeItemName(linked.name) === normalizeItemName(row.name)) return linked;
  }
  for (const name of lootPackSearchNames(row)) {
    const leveled = exactCatalogItemMatch(name, row?.level, rows);
    if (leveled) return leveled;
    const aliased = exactNamedShopItem({ ...row, name }, rows, physical);
    if (aliased) return aliased;
  }
  return null;
}

function exactNamedShopItem(row, rows, physical) {
  const leveled = exactCatalogItemMatch(row?.name, row?.level, rows);
  if (leveled) return leveled;
  // Shop tables usually have a name and no level. The compendium index often omits
  // system.level.value, which makes the leveled match miss every line. A level that
  // does not exist in the packs must not drop the line; use the base physical item.
  const name = normalizeItemName(row?.name);
  if (!name) return null;
  const named = [...new Map(rows.filter((item) =>
    typeof item.uuid === "string" && item.uuid.trim() &&
    normalizeItemName(item.name) === name &&
    physical(item)
  ).map((item) => [item.uuid, item])).values()];
  if (!named.length) return null;
  if (row?.level != null) {
    const atLevel = named.filter((item) => item.level != null && item.level !== "" && Number(item.level) === Number(row.level));
    if (atLevel.length === 1) return atLevel[0];
    if (atLevel.length > 1) return null;
  }
  if (named.length === 1) return named[0];
  const withLevel = named.filter((item) => item.level != null && item.level !== "");
  if (!withLevel.length) return null;
  const lowest = Math.min(...withLevel.map((item) => Number(item.level)));
  const atLowest = withLevel.filter((item) => Number(item.level) === lowest);
  return atLowest.length === 1 ? atLowest[0] : null;
}

function authoredCustomItem(candidate) {
  const item = candidate?.pf2e?.item;
  if (!item || candidate.pf2e?.standaloneRule || ["spell", "feat"].includes(item.type)) return false;
  if (candidate.pf2e?.customParser === "aon-item" || candidate.pf2e?.customParser === "simple-item") return true;
  return item.level != null || Boolean(item.price) || Boolean(item.usage) || Boolean(item.bulk)
    || (Array.isArray(item.traits) && item.traits.length) || (item.type && item.type !== "equipment");
}

function findAuthoredCustomItem(row, itemCandidates) {
  const candidates = Array.isArray(itemCandidates) ? itemCandidates : [];
  if (row?.ambaId) {
    const byId = candidates.find((candidate) => authoredCustomItem(candidate) && (candidate.ambaId === row.ambaId || candidate.id === row.ambaId));
    if (byId) return byId;
  }
  const name = normalizeItemName(row?.name);
  if (!name) return null;
  const matches = candidates.filter((candidate) => authoredCustomItem(candidate) && normalizeItemName(candidate.title) === name);
  return matches.length === 1 ? matches[0] : null;
}

function customLootItem(row, source) {
  const item = { ...(source.pf2e?.item ?? {}) };
  const quantity = Number(row?.quantity);
  if (Number.isInteger(quantity) && quantity > 0) item.quantity = quantity;
  const { unresolved: _unresolved, ...rest } = row;
  return {
    ...rest,
    custom: true,
    unresolved: false,
    customItem: item,
    ...(source.media ? { media: source.media } : {}),
    ...(source.ambaId || source.id ? { ambaId: source.ambaId ?? source.id } : {}),
  };
}

/**
 * Loot actor contents: each catalog line resolves to one exact name+level Item, or to an
 * authored custom AMBA item in the same manifest. Anything else stays unresolved (listed in
 * the loot description, never a fake item).
 */
// Restrict currency and spell scroll components to the system's own packs.
function nativeLootComponent(pack, name, level, type, collection) {
  const prefix = `Compendium.pf2e.${collection}.Item.`;
  const matches = (pack ?? []).filter(row => typeof row.uuid === "string" && row.uuid.startsWith(prefix) &&
    row.type === type && row.level != null && row.level !== "" && Number(row.level) === level &&
    normalizeItemName(row.name) === normalizeItemName(name));
  const distinct = [...new Map(matches.map(row => [row.uuid, row])).values()];
  return distinct.length === 1 ? distinct[0] : null;
}

const LOOT_COIN_NAMES = { pp: "Platinum Pieces", gp: "Gold Pieces", sp: "Silver Pieces", cp: "Copper Pieces" };
function scrollTemplateName(rank, wand = false) {
  const ordinal = `${rank}${({1:"st",2:"nd",3:"rd"})[rank] ?? "th"}`;
  return wand ? `Magic Wand (${ordinal}-Rank Spell)` : `Scroll of ${ordinal}-rank Spell`;
}

export function resolveLootCandidate(candidate, itemPack, itemCandidates) {
  if (candidate.kind !== "loot" && candidate.actorType !== "loot" || candidate.status === "skipped-by-selection") return candidate;
  const rows = Array.isArray(candidate.loot?.items) ? candidate.loot.items : [];
  let resolved = 0;
  let customResolved = 0;
  const items = [];
  for (const row of rows) {
    const lookupRow = row?.formula
      ? { ...row, name: String(row.name ?? "").replace(/^formula\s*:\s*/i, "").trim() }
      : row;
    if (row?.ambaId && (itemCandidates ?? []).some(c => c.pf2e?.standaloneRule && (c.ambaId === row.ambaId || c.id === row.ambaId))) continue;
    if (row?.invalidExplicit) { items.push({ ...row, unresolved: true }); continue; }
    if (row?.baseWeapon) {
      const item = row.customItem;
      const match = item?.type === "weapon" && item.level === row.level && item.damage && item.runes &&
        ["potency", "striking"].every(key => Number.isInteger(item.runes[key]) && item.runes[key] >= 1 && item.runes[key] <= 3)
        ? nativeLootComponent(itemPack, row.baseWeapon, 0, "weapon", "equipment-srd") : null;
      if (match) { resolved++; items.push({ ...row, unresolved: false, compendiumUuid: match.uuid }); }
      else items.push({ ...row, unresolved: true, compendiumUuid: undefined });
      continue;
    }
    if ((row?.customItem?.type === "treasure" || row?.customItem?.type === "consumable") && !row.coin && !row.scroll && !row.wand) {
      const packed = exactShopItemMatch(lookupRow, itemPack);
      if (packed) {
        resolved += 1;
        const { unresolved: _unresolved, customItem: _custom, compendiumUuid: _old, ...rest } = row;
        items.push({ ...rest, unresolved: false, compendiumUuid: packed.uuid, packName: packed.name });
        continue;
      }
      const authored = findAuthoredCustomItem(row, itemCandidates);
      if (authored) {
        resolved += 1;
        customResolved += 1;
        items.push(customLootItem(row, authored));
        continue;
      }
      const item = row.customItem;
      if (Number.isInteger(item.level) && item.level >= 0 && Number.isSafeInteger(row.quantity) && row.quantity > 0 &&
          typeof item.description === "string" && item.description.trim() && item.price && Object.values(item.price).length &&
          Object.entries(item.price).every(([key, value]) => ["gp", "sp", "cp"].includes(key) && Number.isSafeInteger(value) && value >= 0) &&
          Object.keys(item.price).length) {
        resolved++; customResolved++; items.push({ ...row, custom: true, unresolved: false });
      } else items.push({ ...row, unresolved: true });
      continue;
    }
    if (row?.coin || row?.scroll || row?.wand) {
      const { unresolved: _unresolved, compendiumUuid: _old, spellUuid: _oldSpell, customItem: _oldCustom, ...rest } = row;
      if (row.coin) {
        const name = LOOT_COIN_NAMES[row.coin];
        const match = name && row.level === 0 && Number.isSafeInteger(row.quantity) && row.quantity > 0
          ? nativeLootComponent(itemPack, name, 0, "treasure", "equipment-srd") : null;
        if (match) {
          resolved += 1;
          items.push({ ...rest, name, compendiumUuid: match.uuid, packName: match.name });
        } else items.push({ ...rest, unresolved: true });
      } else {
        const { spellName, baseRank, rank } = row.scroll ?? row.wand;
        const wand = Boolean(row.wand);
        const valid = typeof spellName === "string" && spellName.trim() && Number.isInteger(baseRank) && baseRank >= 1 &&
          Number.isInteger(rank) && rank >= baseRank && rank <= (wand ? 9 : 10) && row.level === (wand ? 2 * rank + 1 : 2 * rank - 1);
        const template = valid && nativeLootComponent(itemPack, scrollTemplateName(rank, wand), row.level, "consumable", "equipment-srd");
        const spell = valid && nativeLootComponent(itemPack, spellName, baseRank, "spell", "spells-srd");
        if (template && spell) {
          resolved += 1;
          items.push({ ...rest, compendiumUuid: template.uuid, spellUuid: spell.uuid, packName: template.name });
        } else items.push({ ...rest, unresolved: true });
      }
      continue;
    }
    const match = exactShopItemMatch(lookupRow, itemPack);
    if (match) {
      resolved += 1;
      const { unresolved: _unresolved, compendiumUuid: _old, ...rest } = row;
      items.push({ ...rest, unresolved: false, compendiumUuid: match.uuid, packName: match.name });
      continue;
    }
    if (row?.equipmentId || row?.aonUrl || row?.wgItemId) { items.push({ ...row, unresolved: true }); continue; }
    const source = findAuthoredCustomItem(row, itemCandidates);
    if (source) {
      resolved += 1;
      customResolved += 1;
      items.push(customLootItem(row, source));
      continue;
    }
    // Hyperlinked item/clue without a resolvable authored sibling stays visible for GM review.
    if (row?.ambaId && !row?.equipmentId && !row?.aonUrl && !row?.wgItemId) {
      items.push({ ...row, unresolved: true });
      continue;
    }
    items.push({ ...row, unresolved: true });
  }
  candidate.loot = { ...(candidate.loot ?? {}), items };
  if (rows.length && resolved === rows.length) {
    candidate.status = "native";
    candidate.reason = candidate.provenance?.kind === "shop-loot"
      ? `${resolved} of ${rows.length} shop items converted into the vendor actor.`
      : customResolved
        ? "Loot actor holds authored custom items and any matching PF2e compendium items."
        : "Loot actor holds the resolved PF2e compendium items.";
  } else if (items.length) {
    const unresolved = items.filter((row) => row?.unresolved).length;
    candidate.status = "partial";
    candidate.reason = unresolved
      ? `${resolved} of ${items.length} ${candidate.provenance?.kind === "shop-loot" ? "shop items" : "treasure lines"} converted; ${unresolved} dropped because no exact PF2e Item or authored custom item was available.`
      : candidate.reason;
  }
  return candidate;
}

/** PF2e loot actor. Hidden token, no combat, inventory added only when the actor is new. */
export function lootCreatePayload(candidate) {
  const description = lootDescriptionHtml(candidate);
  return {
    name: String(candidate.title ?? "").trim() || "Treasure",
    type: "loot",
    flags: { [FLAG_SCOPE]: { ...provenanceFlags(candidate), ambaId: candidate.ambaId } },
    prototypeToken: { name: String(candidate.title ?? "").trim() || "Treasure", actorLink: true },
    ...((description || candidate.loot?.sheetType) ? {
      system: {
        ...(description ? { details: { description } } : {}),
        ...(candidate.loot?.sheetType === "Merchant" || candidate.loot?.sheetType === "Loot"
          ? { lootSheetType: candidate.loot.sheetType }
          : {}),
      },
    } : {}),
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function lootDescriptionHtml(candidate) {
  const parts = [];
  if (typeof candidate.journalHtml === "string" && candidate.journalHtml.trim()) parts.push(candidate.journalHtml.trim());
  const unresolved = (candidate.loot?.items ?? []).filter((row) => row?.unresolved && row?.name);
  if (unresolved.length) {
    parts.push(`<p><strong>Not matched to a compendium item:</strong></p><ul>${unresolved
      .map((row) => `<li>${Number(row.quantity) > 1 ? `${Number(row.quantity)} x ` : ""}${escapeHtml(row.name)}</li>`)
      .join("")}</ul>`);
  }
  return parts.join("\n");
}

/** Native catalog treasures must resolve to one exact name+level in the installed Item packs.
 * Without a verified match, keep the authored HTML as a reviewable Journal rather than
 * creating an empty equipment item or silently using an obsolete variant.
 */
export function resolveCatalogTreasureCandidate(candidate, itemPack) {
  if (candidate.kind !== "treasure" || candidate.foundryDocument !== "Item" ||
      candidate.status === "skipped-by-selection") return candidate;
  if (candidate.pf2e?.compendiumOverride && candidate.pf2e?.compendiumUuid) return candidate;

  const name = String(candidate.pf2e?.searchHints?.name ?? "").trim();
  const level = candidate.pf2e?.searchHints?.level;
  const searchNames = name ? lootPackSearchNames({ name, level }) : [];
  const matches = name && Number.isInteger(level)
    ? (itemPack ?? []).filter((row) =>
        typeof row.uuid === "string" && row.uuid.trim() &&
        searchNames.some((search) => normalizeItemName(row.name) === normalizeItemName(search)) &&
        row.level != null && row.level !== "" &&
        CATALOG_ITEM_TYPES.includes(row.type) &&
        Number(row.level) === Number(level))
    : [];
  // Same UUID can be listed more than once through pack indexing; that is not ambiguity.
  const distinct = [...new Map(matches.map((row) => [row.uuid, row])).values()];
  if (distinct.length === 1) {
    const match = distinct[0];
    candidate.title = name;
    candidate.pf2e = {
      ...(candidate.pf2e ?? {}),
      compendiumUuid: match.uuid,
      packMatch: { uuid: match.uuid, name: match.name, score: 160 },
    };
    candidate.status = "native";
    candidate.reason = "Resolved canonical treasure to one exact-name, exact-level Foundry Item compendium entry.";
  } else {
    const { compendiumUuid, packMatch, ...rest } = candidate.pf2e ?? {};
    candidate.pf2e = rest;
    candidate.foundryDocument = "JournalEntry";
    candidate.status = "requires-review";
    candidate.reason = !name || !Number.isInteger(level)
      ? "Catalog treasure lacks a canonical item name or verified level; preserved as Journal for manual resolution."
      : distinct.length === 0
        ? "No exact name+level Item compendium match; preserved as Journal rather than creating fake equipment."
        : "Ambiguous name+level Item compendium matches; preserved as Journal for manual selection.";
  }
  return candidate;
}

/** PF2e Hazard system. NPC fields (abilities, skills, melee items) fail Hazard validation and the actor never appears. */
export function pf2eHazardSystem(candidate) {
  const stats = candidate.pf2e?.stats ?? {};
  const level = stats.level ?? candidate.pf2e?.searchHints?.level ?? 0;
  const saves = stats.saves ?? {};
  const description = typeof candidate.pf2e?.statText === "string" ? candidate.pf2e.statText : "";
  const attributes = {};
  if (stats.ac != null) attributes.ac = { value: stats.ac };
  if (stats.hp != null) attributes.hp = { value: stats.hp, max: stats.hp };
  if (stats.hardness != null) attributes.hardness = stats.hardness;
  // The manifest's hazard stealth number is the printed DC, not the PF2e modifier.
  if (stats.stealth != null) attributes.stealth = { value: Number(stats.stealth) - 10 };
  return {
    details: {
      level: { value: Number.isFinite(Number(level)) ? Number(level) : 0 },
      isComplex: /\bcomplex\s+hazard\b/i.test(String(candidate.title ?? "") + " " + description) || /<strong>\s*Routine\s*<\/strong>/i.test(description),
      ...(description ? { description } : {}),
    },
    attributes,
    saves: {
      ...(saves.fort != null ? { fortitude: { value: saves.fort } } : {}),
      ...(saves.reflex != null ? { reflex: { value: saves.reflex } } : {}),
      ...(saves.will != null ? { will: { value: saves.will } } : {}),
    },
  };
}

export function hazardCreatePayload(candidate) {
  const base = npcCreatePayload({ ...candidate, actorType: "hazard" });
  if (base.pf2e?.compendiumUuid) return base;
  const { items: _items, system: _npcSystem, ...rest } = base;
  return { ...rest, system: pf2eHazardSystem(candidate) };
}

