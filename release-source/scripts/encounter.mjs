// Start a tagged AMBA encounter on the current scene (design doc section 12).
// Tokens published by AMBA carry flags["amba-bridge"].encounterId and start hidden.
const FLAG_SCOPE = "amba-bridge";

const docs = (collection) => {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection.contents)) return collection.contents;
  return [...collection];
};

const flagOf = (doc, key) => doc?.getFlag?.(FLAG_SCOPE, key) ?? doc?.flags?.[FLAG_SCOPE]?.[key];

const sceneIdOf = (combat) => combat?.scene?.id ?? combat?.scene ?? combat?._source?.scene ?? null;

/** Player-owned PC tokens (unlinked tokens use the synthetic actor, which keeps ownership). */
export function isPlayerPcToken(token) {
  const actor = token?.actor;
  return Boolean(actor && actor.hasPlayerOwner && actor.type === "character");
}

export function encounterTokens(scene, encounterId) {
  return docs(scene?.tokens).filter((token) => flagOf(token, "encounterId") === encounterId);
}

/** The combat publish made (or Start encounter started) for this encounter on this scene. Same tag as publish. */
export function findEncounterCombat(game, sceneId, encounterId) {
  return docs(game?.combats).find(
    (combat) => flagOf(combat, "encounterId") === encounterId && sceneIdOf(combat) === sceneId
  );
}

export function encounterCombatStarted(combat) {
  return Boolean(combat && (combat.started || Number(combat.round) > 0));
}

async function getOrCreateCombat(env, scene, encounterId) {
  const existing = findEncounterCombat(env.game, scene.id, encounterId);
  if (existing) return { combat: existing, created: false };
  // A manual Combat is never an AMBA-owned document, even when empty.
  const CombatClass = env.Combat ?? globalThis.CONFIG?.Combat?.documentClass ?? globalThis.Combat;
  // Always pass scene: Combat.scene defaults to null, which makes a global combat shown on every scene.
  const combat = await CombatClass.create({ scene: scene.id, active: true, flags: { [FLAG_SCOPE]: { encounterId } } });
  return { combat, created: true };
}

/**
 * Reveal the encounter's tagged tokens, get or create a scene combat, add the tagged tokens and the
 * player-owned PC tokens, store encounterId on the combat, activate it, and roll NPC initiative.
 * GM only. Returns { ok, reason? , combatId, created, revealed, added }.
 */
export async function startEncounter(encounterId, env = {}) {
  const game = env.game ?? globalThis.game;
  const scene = env.scene ?? globalThis.canvas?.scene;
  if (!game?.user?.isGM) return { ok: false, reason: "Only a GM can start an encounter." };
  if (!encounterId) return { ok: false, reason: "No encounter id." };
  if (!scene) return { ok: false, reason: "No scene is open." };
  const underway = findEncounterCombat(game, scene.id, encounterId);
  if (encounterCombatStarted(underway)) {
    return { ok: true, combatId: underway.id, created: false, alreadyStarted: true, revealed: 0, added: 0 };
  }
  const active = game.combats?.active;
  // Do not reveal tokens, switch trackers or change any combat while an unrelated fight is underway.
  if (active && active !== underway && active.id !== underway?.id && encounterCombatStarted(active)) {
    return { ok: false, reason: "Another combat is already underway. End it before starting this encounter." };
  }
  const tagged = encounterTokens(scene, encounterId);
  if (!tagged.length) return { ok: false, reason: "No tokens on this scene are tagged for that encounter." };

  // Reveal first, so combatants are not created hidden and players see them in the tracker.
  const hiddenIds = tagged.filter((token) => token.hidden).map((token) => token.id);
  if (hiddenIds.length) {
    await scene.updateEmbeddedDocuments("Token", hiddenIds.map((_id) => ({ _id, hidden: false })));
  }

  const { combat, created } = await getOrCreateCombat({ ...env, game }, scene, encounterId);
  const pcs = docs(scene.tokens).filter((token) => isPlayerPcToken(token) && !tagged.includes(token));
  // Publish already created combatants on an inactive combat. Token#inCombat only sees the active
  // combat, so checking it alone adds every published token a second time.
  const already = new Set(
    docs(combat.combatants).map((row) => row?.tokenId ?? row?.token?.id).filter(Boolean)
  );
  // inCombat refers to the active encounter, which may be a different combat.
  const toAdd = [...tagged, ...pcs].filter((token) => token?.id && !already.has(token.id));
  const TokenClass = env.TokenDocument ?? globalThis.CONFIG?.Token?.documentClass ?? globalThis.TokenDocument;
  // Always pass combat: without it createCombatants may make an unscened combat.
  if (toAdd.length) await TokenClass.createCombatants(toAdd, { combat });
  if (!combat.active) await combat.activate();
  // PF2e overrides rollNPC (Perception by default); hazards without initiative are skipped by the system.
  await combat.rollNPC?.();
  return { ok: true, combatId: combat.id, created, revealed: hiddenIds.length, added: toAdd.length };
}

function noteDocument(note) {
  return note?.document ?? note;
}

/** Combat stored on the pin, or the one publish tagged with the same encounter on this scene. */
export function combatForNote(note, env = {}) {
  const game = env.game ?? globalThis.game;
  const doc = noteDocument(note);
  const scene = env.scene ?? doc?.parent ?? globalThis.canvas?.scene;
  const combatId = flagOf(doc, "combatId");
  if (combatId) {
    const linked = docs(game?.combats).find((combat) => combat?.id === combatId);
    const expected = flagOf(doc, "encounterId");
    if (linked && scene?.id && sceneIdOf(linked) === scene.id &&
        expected && flagOf(linked, "encounterId") === expected) return linked;
  }
  const encounterId = flagOf(doc, "encounterId");
  if (!encounterId || !scene?.id) return null;
  return findEncounterCombat(game, scene.id, encounterId) ?? null;
}

/**
 * The encounter pager (1 / 12) shows ui.combat.viewed, which stays put when another
 * combat is merely active. Point that pager at this combat. Do not start it.
 */
export function focusCombatTracker(combat, env = {}) {
  if (!combat) return;
  const ui = env.ui ?? globalThis.ui;
  const tracker = ui?.combat;
  if (tracker) {
    if (tracker.viewed === combat) return;
    tracker.viewed = combat;
    if (typeof tracker.viewCombat === "function") tracker.viewCombat(combat);
    tracker.render?.(true);
    return;
  }
  if (!combat.active && !encounterCombatStarted(combat) && typeof combat.activate === "function") {
    void combat.activate();
  }
}

/** Pin journals store the pinned container as ambaId, the same id as the note's encounter. */
export function journalEncounterId(entry) {
  const flags = entry?.flags?.["amba-bridge"] ?? {};
  return flags.encounterId || flags.ambaId || flags.sourceObjectId || null;
}

/** Show the combat for the journal that is already open. */
export function focusCombatForJournal(entry, env = {}) {
  const encounterId = journalEncounterId(entry);
  if (!encounterId) return null;
  const combat = combatForNote({ flags: { "amba-bridge": { encounterId } } }, env);
  if (combat) focusCombatTracker(combat, env);
  return combat ?? null;
}

/** Header button on an AMBA pin journal, when one of the scene combats matches it. */
export function journalCombatControl(entry, env = {}) {
  const game = env.game ?? globalThis.game;
  if (!game?.user?.isGM) return null;
  const encounterId = journalEncounterId(entry);
  if (!encounterId) return null;
  const combat = combatForNote({ flags: { "amba-bridge": { encounterId } } }, env);
  if (!combat) return null;
  return {
    icon: "fa-solid fa-swords",
    label: "Show Combat",
    action: "ambaShowCombat",
    onClick: () => focusCombatForJournal(entry, env),
  };
}

/**
 * activateNote: double-click still opens the journal (return undefined).
 * When the pin has a combat, show that combat in the tracker without starting it.
 */
export function onActivateNote(note, env = {}) {
  const game = env.game ?? globalThis.game;
  const doc = noteDocument(note);
  const scene = env.scene ?? doc?.parent ?? globalThis.canvas?.scene;
  const combat = combatForNote(note, { ...env, game, scene });
  if (combat) focusCombatTracker(combat, { ...env, game });
  return undefined;
}

function menuElement(li) {
  return li?.jquery ? li[0] : li;
}

/** Note from a directory row, a canvas placeable, or the placeable's document. */
function noteFromMenuTarget(target, scene) {
  const direct = target?.document ?? (target?.flags || target?.getFlag ? target : null);
  if (direct && (flagOf(direct, "encounterId") || flagOf(direct, "combatId"))) return direct;
  const el = menuElement(target);
  const id = el?.dataset?.documentId || el?.dataset?.entryId || el?.dataset?.objectId || target?.id;
  if (!id) return null;
  return docs(scene?.notes).find((row) => row.id === id) ?? null;
}

/** The published combat for the pin under the context menu, on the open scene. */
export function combatForNoteMenu(li, env = {}) {
  const scene = env.scene ?? globalThis.canvas?.scene;
  const note = noteFromMenuTarget(li, scene);
  if (!note) return null;
  return combatForNote(note, { ...env, scene: note.parent ?? scene });
}

/**
 * Right-click on a map pin. Shown only for a GM when this scene already has a combat
 * tagged with the pin's encounter. Double-click is left to the journal.
 */
export function noteContextEntries(env = {}) {
  const start = env.startEncounter ?? startEncounter;
  return [
    {
      name: "Start Combat",
      icon: '<i class="fa-solid fa-swords"></i>',
      condition: (li) => {
        const game = env.game ?? globalThis.game;
        if (!game?.user?.isGM) return false;
        return Boolean(combatForNoteMenu(li, env));
      },
      callback: (li) => {
        const combat = combatForNoteMenu(li, env);
        const encounterId = flagOf(combat, "encounterId");
        if (!encounterId) return undefined;
        return start(encounterId, env);
      },
    },
  ];
}
