// Keep native roll and chat behavior intact. The table contains only a pointer
// to its private companion, never the guidance text itself.
const SCOPE = "amba-bridge";
const BUTTON = ".amba-roll-guidance-button";
const SUMMARY = '[data-application-part="summary"]';
const flags = doc => doc?.flags?.[SCOPE] ?? {};
const rows = collection => Array.isArray(collection) ? collection : collection?.contents ?? [];
// Foundry may assign the journal creator explicit OWNER permissions. A
// known GM's grant does not make guidance accessible to a player. Unknown
// users and non-GM grants remain forbidden; inherited page permissions are
// acceptable only beneath a verified private parent.
function knownGM(id, game) {
  if (id === "default") return false;
  const user = game?.users?.get?.(id) ?? rows(game?.users).find(user => user.id === id)
    ?? (game?.user?.id === id ? game.user : null);
  return user?.isGM === true;
}
function privateLevel(id, level, game, inherit) {
  return level === 0 || (inherit && level === -1) ||
    (Number.isInteger(level) && level >= 1 && level <= 3 && knownGM(id, game));
}
export function privateRollGuidanceOwnership(doc, game, parent = null) {
  const ownership = doc?.ownership;
  const inherit = parent !== null && privateRollGuidanceOwnership(parent, game);
  if (!ownership || typeof ownership !== "object" ||
      !Object.hasOwn(ownership, "default") ||
      !Object.entries(ownership).every(([id, level]) => privateLevel(id, level, game, inherit))) return false;
  // Cross-check effective permissions when native Foundry documents are present.
  if (typeof doc.testUserPermission === "function") {
    try {
      if (rows(game?.users).some(user => user.isGM !== true && doc.testUserPermission(user, "LIMITED"))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function privateRollTableGuidance(table, game) {
  if (!game?.user?.isGM) return null;
  const source = flags(table);
  if (!source.rollTablePresentation || !source.rollTableGuidanceId || !source.rollTableGuidanceKey || !source.moduleId) return null;
  const matches = rows(game.journal).filter(doc => {
    const f = flags(doc);
    return doc.id === source.rollTableGuidanceId && f.kind === "gm-journal" &&
      f.moduleId === source.moduleId && f.ambaId === source.rollTableGuidanceKey + ":gm" &&
      privateRollGuidanceOwnership(doc, game);
  });
  if (matches.length !== 1 || !rows(matches[0].pages).every(page => privateRollGuidanceOwnership(page, game, matches[0])) ||
      !rows(matches[0].pages).some(page => flags(page).pageKey === source.rollTableGuidanceKey + ":guidance" &&
        flags(page).source === source.rollTableGuidanceKey + ":gm")) return null;
  return matches[0];
}

export function installRollTablePresentation(app, html, env = {}) {
  const table = app?.document ?? app?.object;
  const root = app?.element ?? html?.[0] ?? html;
  if (!root?.querySelector || table?.documentName !== "RollTable") return false;
  const managed = flags(table).rollTablePresentation === true;
  const view = managed && app?.isEditMode !== true && app?.mode !== "edit";
  root.classList.toggle("amba-roll-table-sheet", view);
  root.querySelectorAll(BUTTON).forEach(button => button.remove());
  const summary = root.querySelector(SUMMARY);
  summary?.classList.remove("amba-roll-empty-summary");
  if (!view) return false;
  const game = env.game ?? globalThis.game;
  const companion = privateRollTableGuidance(table, game);
  // Foundry V14 exposes a summary part. Do not hide the editor, header or results.
  if (summary && !summary.textContent.trim() && !summary.querySelector("button,input,select,textarea,a,img")) {
    summary.classList.add("amba-roll-empty-summary");
  }
  if (!companion) return false;
  const target = summary ?? root.querySelector(".window-header");
  if (!target) return false;
  const button = root.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "amba-roll-guidance-button";
  button.textContent = "GM guidance";
  button.title = "Open private roll instructions and GM notes";
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    // Re-check identity and permissions on every click, including after republish.
    const current = privateRollTableGuidance(table, game);
    current?.sheet?.render?.({ force: true });
  });
  summary?.classList.remove("amba-roll-empty-summary");
  target.append(button);
  return true;
}


// Guard the normal journal UI for these specific managed companions. Foundry
// GMs retain ultimate authority (e.g. other modules or deliberate macros).
export function isPrivateRollGuidanceDocument(document) {
  const entry = document?.documentName === "JournalEntryPage" ? document.parent : document;
  const f = flags(entry);
  return f.kind === "gm-journal" && (f.rollTableGuidance === true ||
    (typeof f.ambaId === "string" && f.ambaId.startsWith("rolltable:") && f.ambaId.endsWith(":gm")));
}
function shareAction(value) {
  const action = String(value ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return ["show", "showplayers", "showtoplayers", "share", "sharewithplayers", "configureownership", "ownership", "permissions", "configurepermissions"].includes(action);
}
export function restrictRollGuidanceControls(app, controls) {
  if (!isPrivateRollGuidanceDocument(app?.document ?? app?.object) || !Array.isArray(controls)) return;
  for (let i = controls.length - 1; i >= 0; i--) {
    if (shareAction(controls[i]?.action ?? controls[i]?.class)) controls.splice(i, 1);
  }
}
export function protectRollGuidanceSheet(app, html) {
  if (!isPrivateRollGuidanceDocument(app?.document ?? app?.object)) return;
  const root = html?.[0] ?? html ?? app?.element;
  for (const element of root?.querySelectorAll?.("[data-action]") ?? []) {
    if (shareAction(element.dataset.action)) { element.hidden = true; element.setAttribute("aria-hidden", "true"); }
  }
}
// Native preUpdate hooks run for the initiating client. Do not allow an
// accidental ownership grant through the default configuration dialog.
export function guardRollGuidanceOwnership(document, changes, game = globalThis.game) {
  if (!isPrivateRollGuidanceDocument(document) || !changes || typeof changes !== "object") return;
  const keys = Object.keys(changes);
  if (!keys.some(key => key === "ownership" || key.startsWith("ownership.") || key === "-=ownership")) return;
  const patch = changes.ownership;
  const inherit = document?.documentName === "JournalEntryPage" &&
    privateRollGuidanceOwnership(document.parent, game);
  const safe = !keys.includes("-=ownership") &&
    (!Object.hasOwn(changes, "ownership") || (patch && typeof patch === "object" &&
      Object.entries(patch).every(([key,value]) => !key.startsWith("-=") && privateLevel(key, value, game, inherit)))) &&
    keys.filter(key => key.startsWith("ownership.")).every(key => !key.includes("-=") && privateLevel(key.slice("ownership.".length), changes[key], game, inherit));
  if (!safe) {
    globalThis.ui?.notifications?.warn?.("AMBA private RollTable guidance cannot be shared through ownership controls.");
    return false;
  }
}
