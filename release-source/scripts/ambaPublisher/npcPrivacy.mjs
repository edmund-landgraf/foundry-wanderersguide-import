/** PF2e copies actor.system onto the sheet. privateNotes is not a safe place for GM secrets. */

export const NONE = 0;
export const INHERIT = -1;
export const OBSERVER = 2;
export const OWNER = 3;
const FLAG = "amba-bridge";
const GM_NOTES_FOLDER = "GM Notes";
const NPC_NOTES_FOLDER = "NPCs";
const SHARE_ACTIONS = new Set(["configure-ownership", "configureOwnership", "ownership", "show-players", "showPlayers", "share"]);

function rows(collection) {
  return Array.isArray(collection) ? collection : collection?.contents ?? [];
}

/** Write a field on a plain test double without throwing on read-only Foundry DataModel getters. */
function assignPlain(target, key, value) {
  if (!target || typeof target !== "object") return;
  const desc = Object.getOwnPropertyDescriptor(target, key) ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target) ?? {}, key);
  if (desc && desc.writable === false) return;
  if (desc && typeof desc.get === "function" && typeof desc.set !== "function") return;
  try {
    target[key] = value;
  } catch {
    // sealed Foundry document
  }
}

function knownGmUser(id, game) {
  if (!id || id === "default") return false;
  const g = game ?? globalThis.game;
  const user = g?.users?.get?.(id) ?? rows(g?.users).find((u) => u?.id === id) ?? (g?.user?.id === id ? g.user : null);
  return user?.isGM === true;
}

function isGmOnlyLevel(key, value, game, allowInherit) {
  if (value === NONE || value == null) return true;
  if (allowInherit && value === INHERIT) return true;
  return Number.isInteger(value) && value >= 1 && value <= OWNER && knownGmUser(key, game);
}

export function gmPrivateHtml(candidate) {
  const notes = candidate?.npcNotes;
  const html = notes?.gmPrivateHtml || notes?.privateNotes;
  return typeof html === "string" ? html.trim() : "";
}

/** Public description and stats only. Never copies private notes onto the Actor. */
export function narrativeNpcActorSystem(candidate, pf2eNpcSystem) {
  const notes = candidate?.npcNotes;
  const description = typeof notes?.description === "string" ? notes.description : "";
  const sheet = candidate?.pf2e?.stats && typeof pf2eNpcSystem === "function" ? pf2eNpcSystem(candidate) : undefined;
  if (!sheet && !description) return undefined;
  const details = { ...(sheet?.details ?? {}) };
  delete details.privateNotes;
  if (description) details.publicNotes = description;
  return { ...(sheet ?? {}), details };
}

/**
 * Verify a document's ownership grants no access to non-GM players.
 * Foundry v14 automatically adds the creating GM user's ID at OWNER (3) on creation;
 * known GM IDs are allowed while non-GM and unknown user IDs fail closed.
 */
export function ownershipIsGmOnly(doc, game, { allowInherit = false } = {}) {
  const ownership = doc?.ownership;
  if (!ownership || typeof ownership !== "object") return false;
  const def = ownership.default;
  if (def !== NONE && !(allowInherit && def === INHERIT)) return false;
  if (!Object.entries(ownership).every(([key, value]) => isGmOnlyLevel(key, value, game, allowInherit))) {
    return false;
  }
  const g = game ?? globalThis.game;
  if (typeof doc?.testUserPermission === "function") {
    try {
      if (rows(g?.users).some((user) => user && user.isGM !== true && doc.testUserPermission(user, "LIMITED"))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function documentTreeIsGmOnly(doc, game) {
  if (!ownershipIsGmOnly(doc, game)) return false;
  const pages = rows(doc?.pages);
  return pages.every((page) => ownershipIsGmOnly(page, game, { allowInherit: true }));
}

const PRIVATE_HTML_NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodePrivateHtmlEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      if (!Number.isFinite(code) || code <= 0) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return PRIVATE_HTML_NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Canonical GM-note HTML after Foundry entity and whitespace sanitizing. */
export function canonicalPrivateHtml(html) {
  return decodePrivateHtmlEntities(String(html ?? "").replace(/\r\n?/g, "\n"))
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function privateHtmlMatches(stored, expected) {
  return canonicalPrivateHtml(stored) === canonicalPrivateHtml(expected);
}

function looksLikeHtmlBody(text) {
  return /^<[\s\S]*>$/.test(String(text ?? "").trim());
}

function collapseRepeatedPrivateHtml(value) {
  let text = String(value ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  let changed = true;
  while (changed) {
    changed = false;
    const lines = text.split("\n");
    if (lines.length >= 2 && lines.length % 2 === 0) {
      const mid = lines.length / 2;
      const left = lines.slice(0, mid).join("\n").trim();
      const right = lines.slice(mid).join("\n").trim();
      if (left && canonicalPrivateHtml(left) === canonicalPrivateHtml(right)) {
        text = left;
        changed = true;
        continue;
      }
    }
    const kept = [];
    let dropped = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        kept.push(line);
        continue;
      }
      if (kept.some((prev) => canonicalPrivateHtml(prev) === canonicalPrivateHtml(trimmed))) {
        dropped = true;
        continue;
      }
      kept.push(trimmed);
    }
    if (dropped) {
      text = kept.join("\n").trim();
      changed = true;
    }
  }
  return text;
}

function splitPrivateHtmlBodies(value) {
  const text = collapseRepeatedPrivateHtml(value);
  if (!text) return [];
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 1 && lines.every(looksLikeHtmlBody)) return lines;
  return [text];
}

function privateHtmlCovered(bodies, candidate) {
  const key = canonicalPrivateHtml(candidate);
  if (!key) return true;
  if (bodies.some((body) => canonicalPrivateHtml(body) === key)) return true;
  if (canonicalPrivateHtml(bodies.join("\n")) === key) return true;
  const chunks = splitPrivateHtmlBodies(candidate);
  return chunks.length > 1 && chunks.every((chunk) => privateHtmlCovered(bodies, chunk));
}

export function mergePrivateHtml(existing, legacy, incoming) {
  const bodies = [];
  for (const value of [existing, legacy, incoming]) {
    const text = String(value ?? "").trim();
    if (!text || privateHtmlCovered(bodies, text)) continue;
    for (const chunk of splitPrivateHtmlBodies(text)) {
      if (!privateHtmlCovered(bodies, chunk)) bodies.push(chunk);
    }
  }
  return bodies.join("\n");
}

export function actorStillHoldsSecrets(actor) {
  const notes = actor?.system?.details?.privateNotes;
  if (typeof notes === "string" && notes.trim()) return true;
  const flagged = actor?.flags?.[FLAG]?.privateNotes ?? actor?.flags?.[FLAG]?.gmPrivateHtml;
  return typeof flagged === "string" && flagged.trim().length > 0;
}

/**
 * Write the private companion first and verify it. Clear legacy Actor secrets only after that.
 * Fail closed: a failed verify does not grant or restore player permission.
 */
export async function migrateNpcPrivateNotes(actor, candidate, env) {
  const legacy = typeof actor?.system?.details?.privateNotes === "string" ? actor.system.details.privateNotes : "";
  const flagged = actor?.flags?.[FLAG]?.privateNotes ?? actor?.flags?.[FLAG]?.gmPrivateHtml ?? "";
  const incoming = gmPrivateHtml(candidate);
  if (!legacy.trim() && !String(flagged).trim() && !incoming) return { ok: true, migrated: false };
  const companion = await upsertNpcPrivateCompanion(actor, candidate, env, { legacy, flagged });
  if (!companion.ok) return companion;
  if (legacy.trim() || String(flagged).trim()) {
    const cleared = await clearActorSecrets(actor);
    if (!cleared.ok) return cleared;
  }
  if (actorStillHoldsSecrets(actor)) {
    return { ok: false, reason: "actor-still-holds-secrets" };
  }
  return { ok: true, migrated: true, companionId: companion.id };
}

async function clearActorSecrets(actor) {
  const flags = { ...(actor?.flags?.[FLAG] ?? {}) };
  delete flags.privateNotes;
  delete flags.gmPrivateHtml;
  if (typeof actor?.update === "function") {
    await actor.update({
      "system.details.privateNotes": "",
      ["flags." + FLAG + ".-=privateNotes"]: null,
      ["flags." + FLAG + ".-=gmPrivateHtml"]: null,
    });
    // Plain-object test doubles may not process Foundry's -= deletion keys.
    if (actor?.flags?.[FLAG] && (Object.hasOwn(actor.flags[FLAG], "privateNotes") || Object.hasOwn(actor.flags[FLAG], "gmPrivateHtml"))) {
      assignPlain(actor, "flags", { ...(actor.flags ?? {}), [FLAG]: flags });
    }
  } else if (actor?.system?.details) {
    actor.system.details.privateNotes = "";
    if (actor?.flags?.[FLAG]) {
      assignPlain(actor, "flags", { ...(actor.flags ?? {}), [FLAG]: flags });
    }
  }
  if (actorStillHoldsSecrets(actor)) return { ok: false, reason: "secret-clear-failed" };
  return { ok: true };
}

export function findPrivateCompanion(journal, npcId) {
  const list = rows(journal);
  return list.find((entry) => entry?.flags?.[FLAG]?.kind === "npc-private-notes" && entry.flags[FLAG].npcId === npcId) ?? null;
}

function folderParentId(folder) {
  if (!folder?.folder) return undefined;
  return typeof folder.folder === "string" ? folder.folder : folder.folder.id;
}

function documentFolderId(doc) {
  if (!doc?.folder) return undefined;
  return typeof doc.folder === "string" ? doc.folder : doc.folder.id;
}

function isNpcPrivateNotesJournal(entry) {
  if (entry?.flags?.[FLAG]?.kind === "npc-private-notes") return true;
  return typeof entry?.name === "string" && entry.name.startsWith("AMBA GM notes — ");
}

function gmNotesFolderOwnership(folder, game) {
  const ownership = folder?.ownership && typeof folder.ownership === "object" ? { ...folder.ownership } : {};
  ownership.default = NONE;
  for (const key of Object.keys(ownership)) {
    if (key === "default") continue;
    if (!knownGmUser(key, game)) ownership[key] = NONE;
  }
  return ownership;
}

async function lockGmNotesFolder(folder, game) {
  if (!folder?.id || ownershipIsGmOnly(folder, game) || typeof folder.update !== "function") return folder;
  const ownership = gmNotesFolderOwnership(folder, game);
  await folder.update({ ownership });
  assignPlain(folder, "ownership", ownership);
  return folder;
}

async function ensureJournalFolder(env, name, parentId) {
  const game = env?.game ?? globalThis.game;
  const foldersCollection = game?.folders;
  const foldersArePlain = Array.isArray(foldersCollection);
  const parent = parentId || undefined;
  const existing = rows(foldersCollection).find(
    (folder) => folder?.type === "JournalEntry" && folder?.name === name && (folderParentId(folder) || undefined) === parent
  );
  if (existing?.id) return lockGmNotesFolder(existing, game);
  const Folder = env?.Folder ?? globalThis.Folder;
  if (typeof Folder?.create !== "function") return null;
  const created = await Folder.create({
    name,
    type: "JournalEntry",
    ownership: { default: NONE },
    ...(parent ? { folder: parent } : {}),
  });
  if (foldersArePlain && created) foldersCollection.push(created);
  return created?.id ? created : null;
}

/** Reuse or create the root Journal folder that holds AMBA GM notes. */
export async function ensureGmNotesFolder(env) {
  return ensureJournalFolder(env, GM_NOTES_FOLDER);
}

/** NPC notes live in GM Notes / NPCs. */
export async function ensureNpcNotesFolder(env) {
  const parent = await ensureGmNotesFolder(env);
  if (!parent?.id) return null;
  return ensureJournalFolder(env, NPC_NOTES_FOLDER, parent.id);
}

function companionMayMoveToGmNotes(entry, folderId, parentFolderId) {
  const current = documentFolderId(entry);
  if (!current || current === folderId || (parentFolderId && current === parentFolderId)) return true;
  const filed = entry?.flags?.[FLAG]?.filedFolderId;
  return typeof filed === "string" && filed === current;
}

async function fileCompanionInGmNotes(entry, folder) {
  const folderId = folder?.id;
  const parentFolderId = folderParentId(folder);
  if (!entry || !folderId || !companionMayMoveToGmNotes(entry, folderId, parentFolderId)) return entry;
  if (documentFolderId(entry) === folderId && entry?.flags?.[FLAG]?.filedFolderId === folderId) return entry;
  const flags = {
    ...(entry.flags ?? {}),
    [FLAG]: { ...(entry.flags?.[FLAG] ?? {}), filedFolderId: folderId },
  };
  if (typeof entry.update === "function") {
    await entry.update({ folder: folderId, ["flags." + FLAG + ".filedFolderId"]: folderId });
  }
  assignPlain(entry, "folder", folderId);
  assignPlain(entry, "flags", flags);
  return entry;
}

/** Move every AMBA NPC GM notes journal that is still at the root, in GM Notes, or still in the folder AMBA filed it into. */
export async function fileNpcPrivateCompanions(env) {
  const folder = await ensureNpcNotesFolder(env);
  if (!folder?.id) return { ok: false, reason: "gm-notes-folder-unavailable", moved: 0 };
  const game = env?.game ?? globalThis.game;
  let moved = 0;
  for (const entry of rows(game?.journal)) {
    if (!isNpcPrivateNotesJournal(entry)) continue;
    if (!documentTreeIsGmOnly(entry, game)) continue;
    const before = documentFolderId(entry);
    await fileCompanionInGmNotes(entry, folder);
    if (documentFolderId(entry) !== before) moved += 1;
  }
  return { ok: true, folderId: folder.id, moved };
}

export async function upsertNpcPrivateCompanion(actor, candidate, env, extra = {}) {
  const game = env?.game ?? globalThis.game;
  const npcId = candidate?.ambaId || candidate?.id;
  const existing = findPrivateCompanion(game?.journal, npcId);
  const current = pageText(existing);
  const mergedAll = mergePrivateHtml(
    mergePrivateHtml(current, extra.legacy, typeof extra.flagged === "string" ? extra.flagged : ""),
    gmPrivateHtml(candidate),
    ""
  );
  if (existing && !documentTreeIsGmOnly(existing, game)) {
    return { ok: false, reason: "companion-not-gm-only" };
  }
  const folder = await ensureNpcNotesFolder(env);
  if (existing && privateHtmlMatches(current, mergedAll)) {
    if (folder?.id) await fileCompanionInGmNotes(existing, folder);
    return { ok: true, id: existing.id, unchanged: true };
  }
  const page = {
    name: "GM notes",
    type: "text",
    text: { content: mergedAll, format: 1 },
    ownership: { default: NONE },
  };
  const flags = {
    ...(existing?.flags ?? {}),
    [FLAG]: {
      ...(existing?.flags?.[FLAG] ?? {}),
      kind: "npc-private-notes",
      npcId,
      actorId: actor?.id,
      origin: "amba",
      moduleId: candidate?.provenance?.moduleId,
      ...(folder?.id ? { filedFolderId: folder.id } : {}),
    },
  };
  if (existing) {
    if (!documentTreeIsGmOnly(existing, game)) return { ok: false, reason: "companion-not-gm-only" };
    if (typeof existing.update !== "function") return { ok: false, reason: "companion-update-unavailable" };
    const folderPatch = folder?.id && companionMayMoveToGmNotes(existing, folder.id, folderParentId(folder)) ? { folder: folder.id } : {};
    await existing.update({
      name: companionName(actor, candidate),
      ownership: { default: NONE },
      flags,
      ...folderPatch,
    });
    if (folderPatch.folder) assignPlain(existing, "folder", folderPatch.folder);
    const pages = rows(existing.pages);
    const first = pages[0];
    if (first?.update) await first.update({ text: page.text, ownership: { default: NONE } });
    else if (existing.createEmbeddedDocuments) await existing.createEmbeddedDocuments("JournalEntryPage", [page]);
    if (!documentTreeIsGmOnly(existing, game) || !privateHtmlMatches(pageText(existing), mergedAll)) {
      return { ok: false, reason: "companion-verify-failed" };
    }
    return { ok: true, id: existing.id };
  }
  const JournalEntry = env?.JournalEntry;
  if (typeof JournalEntry?.create !== "function") return { ok: false, reason: "journal-create-unavailable" };
  const created = await JournalEntry.create({
    name: companionName(actor, candidate),
    ownership: { default: NONE },
    flags,
    pages: [page],
    ...(folder?.id ? { folder: folder.id } : {}),
  });
  // Foundry v14 can drop pages passed to JournalEntry.create or insert a blank page first.
  if (created?.id && !privateHtmlMatches(pageText(created), mergedAll) && typeof created.createEmbeddedDocuments === "function") {
    const livePages = rows(created.pages);
    const first = livePages[0];
    if (first?.update && !pageText(created).trim()) {
      await first.update({ name: page.name, text: page.text, ownership: { default: NONE } });
    } else if (!livePages.length) {
      await created.createEmbeddedDocuments("JournalEntryPage", [page]);
    }
  }
  if (!created?.id || !documentTreeIsGmOnly(created, game)) return { ok: false, reason: "companion-verify-failed" };
  if (!privateHtmlMatches(pageText(created), mergedAll)) return { ok: false, reason: "companion-verify-failed" };
  return { ok: true, id: created.id };
}

function companionName(actor, candidate) {
  const name = actor?.name || candidate?.title || "NPC";
  return "AMBA GM notes — " + name;
}

function pageText(entry) {
  const pages = rows(entry?.pages);
  const page = pages[0];
  const text = page?.text;
  if (typeof text === "string") return text;
  return String(text?.content ?? "");
}

export function assertGm(game) {
  if (!game?.user?.isGM) {
    const error = new Error("Only a GM can change NPC presentation");
    error.code = "gm-only";
    throw error;
  }
}

export function privacyPreflight(actor, companion, game) {
  if (actorStillHoldsSecrets(actor)) return { ok: false, reason: "actor-still-holds-secrets" };
  if (companion && !documentTreeIsGmOnly(companion, game)) return { ok: false, reason: "companion-not-gm-only" };
  if (companion?.flags?.[FLAG]?.kind === "npc-private-notes" && companion.flags[FLAG].shareable === true) {
    return { ok: false, reason: "companion-marked-shareable" };
  }
  return { ok: true };
}

export function intendedPlayers(game) {
  const users = game?.users?.contents ?? game?.users ?? [];
  const list = Array.isArray(users) ? users : [...users];
  return list.filter((user) => user && !user.isGM && user.active !== false && user.id);
}

/** Grant OBSERVER only. Never OWNER. Does not pop the sheet. */
export function observerGrant(ownership, players) {
  const next = { ...(ownership ?? {}) };
  if (next.default == null) next.default = NONE;
  const granted = [];
  for (const player of players) {
    const current = next[player.id] ?? next.default ?? NONE;
    if (current >= OWNER) continue;
    if (current === OBSERVER) {
      granted.push(player.id);
      continue;
    }
    if (current > OBSERVER) continue;
    next[player.id] = OBSERVER;
    granted.push(player.id);
  }
  return { ownership: next, granted };
}

export function accessStatus(ownership, players, bridgeUserIds) {
  const bridge = new Set(bridgeUserIds ?? []);
  let shared = 0;
  let manual = 0;
  for (const player of players) {
    const level = ownership?.[player.id] ?? ownership?.default ?? NONE;
    if (level === NONE) continue;
    if (level === OBSERVER && bridge.has(player.id)) shared += 1;
    else if (level > NONE) manual += 1;
  }
  if (shared && manual) return "mixed";
  if (manual && !shared) return "manual";
  if (shared) return "shared";
  return "hidden";
}

/** Drop recorded OBSERVER grants. Manual levels and unlisted users stay. */
export function resetBridgeGrants(ownership, bridgeUserIds) {
  const next = { ...(ownership ?? {}) };
  const revoked = [];
  for (const id of bridgeUserIds ?? []) {
    if (next[id] === OBSERVER) {
      next[id] = NONE;
      revoked.push(id);
    }
  }
  return { ownership: next, revoked };
}

export async function shareNpcActor(actor, game, options = {}) {
  assertGm(game);
  const companion = options.companion ?? null;
  const preflight = options.preflight ? options.preflight(actor, companion) : privacyPreflight(actor, companion, game);
  if (!preflight.ok) return { ok: false, popped: false, reason: preflight.reason };
  const players = options.players ?? intendedPlayers(game);
  const { ownership, granted } = observerGrant(actor.ownership, players);
  if (players.some((player) => ownership[player.id] === OWNER && actor.ownership?.[player.id] !== OWNER)) {
    return { ok: false, popped: false, reason: "refused-owner-grant" };
  }
  if (typeof actor.update === "function") await actor.update({ ownership });
  assignPlain(actor, "ownership", ownership);
  const flags = { ...(actor.flags?.[FLAG] ?? {}), bridgeSharedUserIds: [...new Set([...(actor.flags?.[FLAG]?.bridgeSharedUserIds ?? []), ...granted])] };
  if (typeof actor.update === "function") await actor.update({ ["flags." + FLAG]: flags });
  assignPlain(actor, "flags", { ...(actor.flags ?? {}), [FLAG]: flags });
  const verified = players.every((player) => {
    const level = actor.ownership?.[player.id] ?? actor.ownership?.default ?? NONE;
    return level >= OBSERVER && (level !== OWNER || ownership[player.id] === OWNER);
  });
  if (!verified) return { ok: false, popped: false, reason: "grant-failed" };
  try {
    if (typeof options.popout === "function") await options.popout(actor, players);
    return { ok: true, popped: true, granted };
  } catch {
    return { ok: true, popped: false, partial: true, reason: "popout-failed", granted };
  }
}

export async function showNpcCard(actor, game, popout) {
  assertGm(game);
  const before = JSON.stringify(actor.ownership ?? {});
  await popout(actor);
  if (JSON.stringify(actor.ownership ?? {}) !== before) {
    return { ok: false, reason: "show-card-changed-ownership" };
  }
  return { ok: true, popped: true };
}

export async function unshareNpcActor(actor, game) {
  assertGm(game);
  const bridgeIds = actor?.flags?.[FLAG]?.bridgeSharedUserIds ?? [];
  const { ownership, revoked } = resetBridgeGrants(actor.ownership, bridgeIds);
  const players = intendedPlayers(game);
  if (typeof actor.update === "function") {
    await actor.update({ ownership, ["flags." + FLAG + ".bridgeSharedUserIds"]: [] });
  }
  assignPlain(actor, "ownership", ownership);
  if (actor.flags?.[FLAG]) {
    assignPlain(actor.flags[FLAG], "bridgeSharedUserIds", []);
  }
  const status = accessStatus(actor.ownership, players, []);
  return { ok: true, revoked, status };
}

export async function pushNpcPortrait(actor, game, shareArt) {
  assertGm(game);
  const before = JSON.stringify(actor.ownership ?? {});
  const src = typeof actor?.img === "string" ? actor.img.trim() : "";
  if (!src) return { ok: false, reason: "no-art" };
  const opened = await shareArt({ src, title: actor.name || "NPC" }, game);
  if (!opened) return { ok: false, reason: "portrait-transport-failed" };
  if (JSON.stringify(actor.ownership ?? {}) !== before) return { ok: false, reason: "portrait-changed-ownership" };
  return { ok: true };
}

export function companionIsPresentationTarget(doc) {
  return doc?.flags?.[FLAG]?.kind === "npc-private-notes";
}

function isNpcPrivateCompanion(doc) {
  return companionIsPresentationTarget(doc) || companionIsPresentationTarget(doc?.parent);
}

function isShareAction(action) {
  const text = String(action ?? "").trim();
  return SHARE_ACTIONS.has(text) || /(?:ownership|show[-_]?players|share)/i.test(text);
}

export function restrictNpcCompanionControls(app, controls) {
  if (!isNpcPrivateCompanion(app?.document ?? app?.object) || !Array.isArray(controls)) return;
  for (let i = controls.length - 1; i >= 0; i--) {
    if (isShareAction(controls[i]?.action ?? controls[i]?.class)) controls.splice(i, 1);
  }
}

export function protectNpcCompanionSheet(app, html) {
  if (!isNpcPrivateCompanion(app?.document ?? app?.object)) return;
  const root = html?.[0] ?? html ?? app?.element;
  for (const element of root?.querySelectorAll?.("[data-action]") ?? []) {
    if (isShareAction(element.dataset.action)) {
      element.hidden = true;
      element.setAttribute("aria-hidden", "true");
    }
  }
}

/** Block accidental player ownership grants on AMBA NPC private-notes companion journals. */
export function guardNpcCompanionOwnership(document, changes, game = globalThis.game) {
  if (!isNpcPrivateCompanion(document) || !changes || typeof changes !== "object") return;
  const keys = Object.keys(changes);
  if (!keys.some((key) => key === "ownership" || key.startsWith("ownership.") || key === "-=ownership")) return;
  const patch = changes.ownership;
  const allowInherit = document?.documentName === "JournalEntryPage" && ownershipIsGmOnly(document.parent, game);
  const safe = !keys.includes("-=ownership") &&
    (!Object.hasOwn(changes, "ownership") || (patch && typeof patch === "object" &&
      Object.entries(patch).every(([key, value]) => !key.startsWith("-=") && isGmOnlyLevel(key, value, game, allowInherit)))) &&
    keys.filter((key) => key.startsWith("ownership.")).every((key) => !key.includes("-=") && isGmOnlyLevel(key.slice("ownership.".length), changes[key], game, allowInherit));
  if (!safe) {
    globalThis.ui?.notifications?.warn?.("AMBA NPC GM notes cannot be shared through ownership controls.");
    return false;
  }
}
