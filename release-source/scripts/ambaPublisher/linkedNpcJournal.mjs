import { shareReadAloudArt } from "./chatPush.mjs";
import {
  accessStatus,
  assertGm,
  companionIsPresentationTarget,
  findPrivateCompanion,
  intendedPlayers,
  pushNpcPortrait,
  shareNpcActor,
  showNpcCard,
  unshareNpcActor,
} from "./npcPrivacy.mjs";

const FLAG = "amba-bridge";
const SECTION = "amba-linked-npcs";

function actorsOf(game) {
  const actors = game?.actors;
  return actors?.contents ?? (Array.isArray(actors) ? actors : []);
}

export function findLinkedActor(game, npcId) {
  return actorsOf(game).find((actor) => {
    const flags = actor?.flags?.[FLAG] ?? {};
    return flags.ambaId === npcId || flags.sourceObjectId === npcId;
  }) ?? null;
}

function statusLabel(status) {
  if (status === "shared") return "Shared with players";
  if (status === "mixed") return "Mixed — AMBA share plus manual ownership";
  if (status === "manual") return "Manual ownership only";
  return "Not shared";
}

export function installLinkedNpcControls(app, root, env = {}) {
  const game = env.game ?? globalThis.game;
  if (!root?.querySelectorAll) return 0;
  for (const old of root.querySelectorAll("." + SECTION)) old.remove();
  const doc = app?.document ?? app?.object;
  if (!game?.user?.isGM || !doc || doc.documentName !== "JournalEntry") return 0;
  if (companionIsPresentationTarget(doc)) return 0;
  const pages = doc.pages?.contents ?? (Array.isArray(doc.pages) ? doc.pages : []);
  let count = 0;
  for (const page of pages) {
    const ids = page?.flags?.[FLAG]?.linkedNpcIds;
    if (!Array.isArray(ids) || !ids.length) continue;
    const host = root.querySelector?.(`[data-page-id="${page.id}"]`) ?? null;
    if (!host?.append || !host.ownerDocument) continue;
    host.append(renderLinkedNpcSection(host.ownerDocument, ids, game, env));
    count += 1;
  }
  return count;
}

export function renderLinkedNpcSection(doc, npcIds, game, env = {}) {
  const section = doc.createElement("section");
  section.className = SECTION;
  section.dataset.gmOnly = "true";
  const title = doc.createElement("h3");
  title.textContent = "Linked NPCs";
  section.append(title);
  const players = intendedPlayers(game);
  for (const npcId of npcIds) {
    const actor = findLinkedActor(game, npcId);
    const row = doc.createElement("div");
    row.className = "amba-linked-npc";
    const img = doc.createElement("img");
    img.alt = "";
    img.width = 48;
    img.height = 48;
    if (actor?.img) img.src = actor.img;
    const name = doc.createElement("span");
    name.textContent = actor?.name || npcId;
    const status = doc.createElement("span");
    const bridgeIds = actor?.flags?.[FLAG]?.bridgeSharedUserIds ?? [];
    const current = actor ? accessStatus(actor.ownership, players, bridgeIds) : "hidden";
    status.textContent = actor ? statusLabel(current) : "Actor not in this world";
    status.dataset.access = current;
    row.append(img, name, status);
    if (actor) {
      const refreshStatus = () => {
        const nextBridgeIds = actor?.flags?.[FLAG]?.bridgeSharedUserIds ?? [];
        const next = accessStatus(actor.ownership, intendedPlayers(game), nextBridgeIds);
        status.textContent = statusLabel(next);
        status.dataset.access = next;
      };
      row.append(
        actionButton(doc, "Share", () => runShare(actor, game, env), { actor, refreshStatus, env }),
        actionButton(doc, "Unshare", () => unshareNpcActor(actor, game), { actor, refreshStatus, env }),
        actionButton(doc, "Show Card", () => showNpcCard(actor, game, (target) => popoutActor(target, env, false)), { actor, refreshStatus, env }),
        actionButton(doc, "Push Portrait", () => pushNpcPortrait(actor, game, (target, gameLike) => shareReadAloudArt(target, gameLike, { includeGm: false })), { actor, refreshStatus, env }),
      );
    }
    section.append(row);
  }
  return section;
}

function reasonMessage(label, actor, reason) {
  const name = actor?.name || "NPC";
  switch (reason) {
    case "actor-still-holds-secrets":
      return label + " refused for " + name + ": actor still holds private GM notes. Republish to migrate them first.";
    case "companion-not-gm-only":
      return label + " refused for " + name + ": GM notes companion journal is not GM-only.";
    case "companion-marked-shareable":
      return label + " refused for " + name + ": GM notes companion is marked shareable.";
    case "refused-owner-grant":
      return label + " refused for " + name + ": would have granted OWNER permission to a player.";
    case "grant-failed":
      return label + " failed for " + name + ": player Observer ownership could not be verified.";
    case "popout-failed":
      return name + " was shared with players, but opening the sheet on player clients failed.";
    case "no-art":
      return label + " skipped for " + name + ": actor has no portrait image.";
    case "portrait-transport-failed":
      return label + " failed for " + name + ": could not push portrait to players.";
    case "show-card-changed-ownership":
    case "portrait-changed-ownership":
      return label + " warning for " + name + ": unexpected ownership change detected.";
    default:
      return label + " did not complete for " + name + " (" + (reason || "unknown error") + ").";
  }
}

function notifyResult(label, actor, result, env) {
  const notifications = env?.ui?.notifications ?? globalThis.ui?.notifications;
  if (!result || typeof result !== "object") return;
  if (result.ok === false || result.partial) {
    notifications?.warn?.(reasonMessage(label, actor, result.reason));
    return;
  }
  if (label === "Share") notifications?.info?.("Shared " + (actor?.name || "NPC") + " with players.");
  else if (label === "Unshare") notifications?.info?.("Revoked AMBA player share for " + (actor?.name || "NPC") + ".");
}

function actionButton(doc, label, run, { actor, refreshStatus, env } = {}) {
  const button = doc.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    button.disabled = true;
    Promise.resolve()
      .then(() => run())
      .then((result) => {
        refreshStatus?.();
        notifyResult(label, actor, result, env);
      })
      .catch((error) => {
        console.warn("amba-bridge | linked NPC", error);
        const notifications = env?.ui?.notifications ?? globalThis.ui?.notifications;
        notifications?.warn?.(label + " failed for " + (actor?.name || "NPC") + ": " + (error instanceof Error ? error.message : String(error)));
      })
      .finally(() => { button.disabled = false; });
  });
  return button;
}

async function runShare(actor, game, env) {
  assertGm(game);
  const companion = findPrivateCompanion(game.journal, actor?.flags?.[FLAG]?.ambaId || actor?.flags?.[FLAG]?.sourceObjectId);
  return shareNpcActor(actor, game, {
    companion,
    popout: (target) => popoutActor(target, env, true),
  });
}

async function popoutActor(actor, env, required) {
  const open = env.openActorSheet ?? defaultOpenActorSheet;
  const result = await open(actor);
  if (required && result === false) throw new Error("popout-failed");
  return result;
}

function defaultOpenActorSheet(actor) {
  const game = globalThis.game;
  if (!game?.socket?.emit || !actor?.id) return false;
  game.socket.emit("module.amba-bridge", { type: "show-actor", actorId: actor.id });
  return true;
}
