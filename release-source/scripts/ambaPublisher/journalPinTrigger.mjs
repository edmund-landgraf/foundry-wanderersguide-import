/**
 * Walk-on journal pins. A region script calls enter(). The active GM posts the
 * card and writes flags. With no GM online, the paired player host does.
 * The walking client pauses its own move.
 */
import { postReadAloudChat, postedReadAloudChat } from "./chatPush.mjs";
import { findJournalPassages } from "./journalNarration.mjs";
import { fullerJournalTitle } from "./journalText.mjs";
import { stopAllAmbaContainerPlaylists } from "../journalPlaylist.mjs";
import { clientDrivesJournalPins, silenceAmbaNarration, startNarration, stopNarration } from "./narration.mjs";

const FLAG = "amba-bridge";
const SOCKET = "module.amba-bridge";
let activePinRun = 0;

const resumes = new Map();

export function journalPinScript(pinId) {
  const id = JSON.stringify(String(pinId ?? ""));
  return `globalThis.ambaJournalPin?.enter?.(event, ${id});`;
}

const PIN_MARKED = ".read-aloud,.readaloud,.read-aloud-box,.descriptive,.amba-read-aloud-body,.boxed-text";
const PIN_PRIVATE = ".gm-note,.gm-only,.secret,.spoiler,.gm-guidance,.private";

function firstMarkedReadAloud(root) {
  for (const el of root.querySelectorAll(PIN_MARKED)) {
    if (el.parentElement?.closest(PIN_MARKED)) continue;
    if (el.closest(PIN_PRIVATE)) continue;
    return el;
  }
  return null;
}

function firstReadAloud(html) {
  const source = String(html ?? "");
  if (!source.trim() || typeof DOMParser === "undefined") return "";
  const doc = new DOMParser().parseFromString(`<div id="amba-pin-card">${source}</div>`, "text/html");
  const root = doc.getElementById("amba-pin-card");
  // Contiguous marked paragraphs are one journal Speak track. A walk-on region
  // plays only the first outermost read-aloud, even when the next one follows.
  const marked = firstMarkedReadAloud(root);
  if (marked) {
    const holder = doc.createElement("div");
    holder.appendChild(marked.cloneNode(true));
    const passages = findJournalPassages(holder, { allowHeadings: true });
    if (passages[0]?.text) return passages[0].text;
  }
  const passages = findJournalPassages(root, { allowHeadings: true });
  return passages[0]?.text ?? "";
}

/** The container the pin belongs to, such as "Passad' Mansion". The page name is often just "Main". */
export function journalPinContainerTitle(candidate) {
  const linked = typeof candidate?.pin?.linkedTitle === "string" ? candidate.pin.linkedTitle.trim() : "";
  return linked || (typeof candidate?.title === "string" ? candidate.title.trim() : "");
}

function journalPageImageKey(page) {
  const scope = page?.flags?.["amba-bridge"] ?? {};
  return typeof page?.sourceId === "string" ? page.sourceId : typeof scope.pageKey === "string" ? scope.pageKey : "";
}

/** Art 2+ belong to later read-alouds. A walk-on region never plays those. */
function laterBackgroundArt(page) {
  const key = journalPageImageKey(page);
  if (/:background-art:\d+$/.test(key)) return true;
  return /^Art (?:[2-9]|[1-9]\d+)$/.test(String(page?.name ?? "").trim());
}

export function journalPinCard(pages, containerTitle = "") {
  const list = Array.isArray(pages) ? pages : [];
  const textPages = list.filter((page) => page?.type === "text" && !page.gmOnly && String(page.text ?? "").trim());
  // Item pictures are stored first. The location background is appended last
  // when there is one image. With several built-in images, the first is tagged
  // `${containerId}:background-art` and the rest must not replace the backdrop.
  const images = list.filter((page) => page?.type === "image" && !page.gmOnly && page.src && !laterBackgroundArt(page));
  const background = images.filter((page) => /:background-art$/.test(journalPageImageKey(page)));
  const lastTextIndex = list.reduce(
    (max, page, index) => (page?.type === "text" && !page.gmOnly ? index : max),
    -1
  );
  const imagesAfterNarrative = images.filter((page) => list.indexOf(page) > lastTextIndex);
  const image =
    background[0] ??
    imagesAfterNarrative[imagesAfterNarrative.length - 1] ??
    images[images.length - 1];
  let text = "";
  for (const page of textPages) {
    text = firstReadAloud(page.text);
    if (text) break;
  }
  return {
    title: fullerJournalTitle(containerTitle, textPages[0]?.name) || "Journal",
    text,
    imageUrl: typeof image?.src === "string" ? image.src : "",
  };
}

function gridSize(scene) {
  const size = Number(scene?.grid?.size);
  return size > 0 ? size : 100;
}

function pinPoint(scene, nx, ny) {
  // The map image is scene.width by scene.height, starting at sceneX/sceneY.
  // sceneWidth includes the padding around that image, so scaling by it walks
  // the square several grid cells off the painted pin.
  const dimensions = scene?.dimensions;
  const width = Number(scene?.width) > 0 ? Number(scene.width) : Number(dimensions?.width);
  const height = Number(scene?.height) > 0 ? Number(scene.height) : Number(dimensions?.height);
  const originX = Number(dimensions?.sceneX) || 0;
  const originY = Number(dimensions?.sceneY) || 0;
  if (width > 0 && height > 0) return { x: originX + nx * width, y: originY + ny * height };
  return { x: nx * 4000, y: ny * 3000 };
}

export function journalPinRegionData(scene, candidate) {
  const point = pinPoint(scene, candidate.placement.x, candidate.placement.y);
  const size = gridSize(scene);
  const visibility = globalThis.foundry?.CONST?.REGION_VISIBILITY?.GAMEMASTER ?? globalThis.CONST?.REGION_VISIBILITY?.GAMEMASTER ?? 1;
  return {
    name: candidate.pin?.label || candidate.title || "Journal",
    visibility,
    color: "#ff6400",
    shapes: [{
      type: "rectangle",
      x: Math.round(point.x - size / 2),
      y: Math.round(point.y - size / 2),
      width: size,
      height: size,
      rotation: 0,
      hole: false,
    }],
    behaviors: [{
      name: "Journal trigger",
      type: "executeScript",
      disabled: false,
      system: { events: ["tokenMoveIn"], source: journalPinScript(candidate.id) },
    }],
    flags: { [FLAG]: { journalPin: true, candidateId: candidate.id } },
  };
}

function regionList(scene) {
  const regions = scene?.regions;
  return regions?.contents ?? regions?.values?.() ?? [];
}

function isPlayerToken(token) {
  const actor = token?.actor;
  if (!actor || actor.type !== "character") return false;
  return actor.hasPlayerOwner === true;
}

function pinChatId(pinId) {
  return `journal-pin:${pinId}`;
}

/** The chat card is the visit. Deleting that message makes the square unvisited. */
function visitedPin(pinId) {
  return Boolean(postedReadAloudChat(pinChatId(pinId)));
}

function holdResume(tokenId, resume) {
  if (!tokenId || typeof resume !== "function") return;
  resumes.set(tokenId, resume);
}

function haltWalk(token) {
  // pauseMovement gives a resume callback the table unlock must call on every client.
  if (typeof token?.pauseMovement === "function") {
    const resume = token.pauseMovement();
    if (typeof resume === "function") holdResume(token.id, resume);
    return;
  }
  if (typeof token?.stopMovement === "function") {
    try { token.stopMovement(); } catch { /* ignore */ }
  }
}

function releaseResume(tokenId) {
  const resume = resumes.get(tokenId);
  resumes.delete(tokenId);
  if (typeof resume === "function") void Promise.resolve(resume()).catch(() => {});
}

async function clearMovementLock(scene) {
  if (!scene?.getFlag?.(FLAG, "movementLocked")) return;
  if (typeof scene.unsetFlag === "function") await scene.unsetFlag(FLAG, "movementLocked");
}

export function registerJournalPinHooks() {
  globalThis.ambaJournalPin = { enter };
  // A reload drops the in-memory card, so a lock left from the last session
  // would freeze every player with nothing playing.
  const scenes = globalThis.game?.scenes?.contents;
  if (clientDrivesJournalPins() && Array.isArray(scenes)) {
    for (const scene of scenes) {
      void clearMovementLock(scene);
      if (scene?.getFlag?.(FLAG, "exploredPins") && typeof scene.unsetFlag === "function") {
        void scene.unsetFlag(FLAG, "exploredPins");
      }
    }
  }
  globalThis.Hooks?.on?.("updateScene", (scene, changes) => {
    const scope = changes?.flags?.[FLAG];
    if (!scope) return;
    const removed = Object.prototype.hasOwnProperty.call(scope, "-=movementLocked")
      || scope.movementLocked === null
      || scope.movementLocked === false;
    if (removed || !scene?.getFlag?.(FLAG, "movementLocked")) {
      for (const tokenId of [...resumes.keys()]) releaseResume(tokenId);
    }
  });
  globalThis.Hooks?.on?.("preMoveToken", (token) => {
    const scene = token?.parent;
    if (!scene?.getFlag?.(FLAG, "movementLocked")) return;
    if (globalThis.game?.user?.isGM) return;
    return false;
  });
  globalThis.game?.socket?.on?.(SOCKET, (payload, userId) => {
    if (payload?.type !== "journal-pin-resume") return;
    const gm = globalThis.game?.users?.get?.(userId);
    if (!gm?.isGM) return;
    releaseResume(payload.tokenId);
  });
}

function playlistForContainer(containerId) {
  if (!containerId) return null;
  const list = globalThis.game?.playlists?.contents ?? Array.from(globalThis.game?.playlists?.values?.() ?? []);
  return list.find((playlist) => {
    const linked = playlist?.getFlag?.(FLAG, "containerId") ?? playlist?.flags?.[FLAG]?.containerId;
    return linked === containerId;
  }) ?? null;
}

async function startPinPlaylist(containerId, isCurrent = () => true) {
  if (!isCurrent()) return;
  // A previous timed-out pin can leave narration pending even after its token
  // was unlocked. Clear that state before starting the next location.
  stopNarration();
  await stopAllAmbaContainerPlaylists();
  if (!isCurrent()) return;
  const playlist = playlistForContainer(containerId);
  if (!playlist || typeof playlist.playAll !== "function") return;
  try {
    // Do not zero the live sound after playAll. Foundry copies that gain into the
    // playback sync, so a GM mute silences the players who just entered the square.
    await playlist.playAll();
  } catch (err) {
    console.warn("amba-bridge | journal pin playlist", err);
  }
}

async function stopPinReadAloudAudio() {
  await stopAllAmbaContainerPlaylists();
  silenceAmbaNarration();
}

/**
 * Chat card, shared art popout, ambient playlist, and player-only narration.
 * Unlock happens in enter() after this finishes (or times out).
 */
async function playCard(scene, token, pinId, pages, containerTitle = "", containerId = "", isCurrent = () => true) {
  const card = journalPinCard(pages, containerTitle);
  if (!card.text && !card.imageUrl) {
    console.warn("amba-bridge | journal pin trigger has no player text or art", pinId, pages?.length ?? 0);
    return;
  }

  await startPinPlaylist(containerId, isCurrent);
  if (!isCurrent()) return;

  if (card.text || card.imageUrl) {
    try {
      await postReadAloudChat({
        id: pinChatId(pinId),
        title: card.title,
        text: card.text,
        ...(card.imageUrl ? { imageUrl: card.imageUrl, imageFirst: true } : {}),
      }, scene);
    } catch (err) {
      console.warn("amba-bridge | journal pin chat", err);
    }
  }

  try {
    if (card.text && isCurrent()) {
      await startNarration(card.text, { art: null, key: pinChatId(pinId), playersOnly: true, notify: false });
    }
  } catch (err) {
    console.warn("amba-bridge | journal pin narration", err);
  } finally {
    if (isCurrent()) await stopPinReadAloudAudio();
  }
}

export async function enter(event, pinId) {
  const token = event?.data?.token;
  const scene = token?.parent;
  if (!token || !scene || !pinId) return;
  if (!isPlayerToken(token)) return;
  if (visitedPin(pinId) || scene.getFlag?.(FLAG, "movementLocked")) return;
  if (event.user?.isSelf) haltWalk(token);
  if (!clientDrivesJournalPins()) return;
  const pages = scene.getFlag?.(FLAG, "journalPinPages")?.[pinId] ?? [];
  const containerTitle = scene.getFlag?.(FLAG, "journalPinTitles")?.[pinId] ?? "";
  const containerId = scene.getFlag?.(FLAG, "journalPinContainerIds")?.[pinId] ?? "";
  const runId = ++activePinRun;
  const isCurrent = () => activePinRun === runId;
  try {
    await scene.setFlag(FLAG, "movementLocked", true);
  } catch (err) {
    console.warn("amba-bridge | journal pin could not lock movement", err);
  }
  let stalled;
  const unlockTable = async () => {
    await stopPinReadAloudAudio();
    await clearMovementLock(scene);
    releaseResume(token.id);
    globalThis.game?.socket?.emit?.(SOCKET, { type: "journal-pin-resume", tokenId: token.id });
  };
  let completed = false;
  try {
    await Promise.race([
      playCard(scene, token, pinId, pages, containerTitle, containerId, isCurrent).then(() => { completed = true; }),
      new Promise((resolve) => { stalled = setTimeout(resolve, 120000); }),
    ]);
    if (isCurrent()) {
      activePinRun++;
      if (!completed) stopNarration();
    }
    await unlockTable();
  } finally {
    clearTimeout(stalled);
    if (scene.getFlag?.(FLAG, "movementLocked")) await unlockTable();
  }
}

/** Store the card pages on the scene and create or refresh one region per triggered pin. */
export async function syncJournalPinRegions(scene, candidates, enabled) {
  if (!scene) return;
  const existing = [...regionList(scene)].filter((region) => region?.flags?.[FLAG]?.journalPin);
  if (!enabled) {
    const ids = existing.map((region) => region.id).filter(Boolean);
    if (ids.length && typeof scene.deleteEmbeddedDocuments === "function") {
      await scene.deleteEmbeddedDocuments("Region", ids);
    }
    if (typeof scene.unsetFlag === "function") await scene.unsetFlag(FLAG, "triggerJournalEntries");
    return;
  }
  const pins = candidates.filter((candidate) => candidate?.trigger?.region && candidate.placement);
  const pages = {};
  const titles = {};
  const containers = {};
  for (const candidate of pins) {
    pages[candidate.id] = candidate.journalPages ?? [];
    titles[candidate.id] = journalPinContainerTitle(candidate);
    containers[candidate.id] = candidate.pin?.containerId ?? "";
  }
  if (typeof scene.setFlag === "function") {
    await scene.setFlag(FLAG, "triggerJournalEntries", true);
    await scene.setFlag(FLAG, "journalPinPages", pages);
    await scene.setFlag(FLAG, "journalPinTitles", titles);
    await scene.setFlag(FLAG, "journalPinContainerIds", containers);
  }
  const byId = new Map(existing.map((region) => [region.flags?.[FLAG]?.candidateId, region]));
  for (const candidate of pins) {
    const data = journalPinRegionData(scene, candidate);
    const current = byId.get(candidate.id);
    byId.delete(candidate.id);
    if (current && typeof current.update === "function") {
      // v14 keeps shapes on the Region. RegionShape is not an embedded document.
      await current.update({
        name: data.name,
        color: data.color,
        visibility: data.visibility,
        shapes: data.shapes,
      });
      const behavior = [...(current.behaviors?.contents ?? [])][0];
      if (behavior && typeof behavior.update === "function") {
        await behavior.update({ disabled: false, system: data.behaviors[0].system });
      } else if (typeof current.createEmbeddedDocuments === "function") {
        await current.createEmbeddedDocuments("RegionBehavior", data.behaviors);
      }
    } else if (typeof scene.createEmbeddedDocuments === "function") {
      await scene.createEmbeddedDocuments("Region", [data]);
    }
  }
  const stale = [...byId.values()].map((region) => region.id).filter(Boolean);
  if (stale.length && typeof scene.deleteEmbeddedDocuments === "function") {
    await scene.deleteEmbeddedDocuments("Region", stale);
  }
}
