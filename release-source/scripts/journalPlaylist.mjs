import { finishAudio, registerAudio, updateAudio } from "./audioRegistry.mjs";
import { cancelPendingAudio } from "./audioCleanup.mjs";

const FLAG_SCOPE = "amba-bridge";
const AMBIENT_VOLUME = "ambientVolume";
const SLIDER = "amba-ambient-volume";

function clampVolume(value, fallback = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(1, number));
}

export function readAmbientVolume(game) {
  return clampVolume(game?.settings?.get?.(FLAG_SCOPE, AMBIENT_VOLUME), 1);
}

export function writeAmbientVolume(game, value) {
  const volume = clampVolume(value, 1);
  const set = game?.settings?.set?.(FLAG_SCOPE, AMBIENT_VOLUME, volume);
  return set ?? volume;
}

export function registerAmbientVolumeSetting(game = globalThis.game) {
  game?.settings?.register?.(FLAG_SCOPE, AMBIENT_VOLUME, {
    scope: "client", config: false, type: Number, default: 1,
  });
}

export function playlistSounds(playlist) {
  const sounds = playlist?.sounds;
  if (!sounds) return [];
  if (Array.isArray(sounds)) return sounds;
  if (Array.isArray(sounds.contents)) return sounds.contents;
  if (typeof sounds.values === "function") return [...sounds.values()];
  return [];
}

/** Scale each layer's authored volume on the live playback only. Do not write the document. */
export function applyPlaylistMasterVolume(playlist, master) {
  const gain = clampVolume(master, 1);
  for (const sound of playlistSounds(playlist)) {
    const base = Number(sound?.volume);
    const playback = sound?.sound;
    if (!playback || !Number.isFinite(base)) continue;
    playback.volume = Math.max(0, Math.min(1, base * gain));
  }
}

function playlistLayerPath(layer) {
  const path = layer?.path ?? layer?.src;
  return typeof path === "string" && path.trim() ? path.trim() : "";
}

function stopPreviewSound(sound) {
  try {
    Promise.resolve(sound?.stop?.()).catch(() => {});
  } catch { /* ignore */ }
}

/** GM-only local preview. Never calls Playlist#playAll, so players stay silent. */
export function applyGmPlaylistPreviewVolume(preview, master) {
  if (!preview?.layers?.length) return;
  const gain = clampVolume(master, 1);
  for (const entry of preview.layers) {
    const base = Number(entry.layer?.volume);
    const playback = entry.sound;
    if (!playback || !Number.isFinite(base)) continue;
    playback.volume = Math.max(0, Math.min(1, base * gain));
  }
}

export function stopGmPlaylistPreview(preview) {
  if (!preview) return;
  preview.cancelled = true;
  for (const id of preview.registryIds ?? []) finishAudio(id, "stopped", "GM preview stopped");
  preview.registryIds?.clear();
  for (const src of preview.sources ?? []) {
    for (const sound of cancelPendingAudio(preview.game, (candidate) => candidate?.src === src)) {
      stopPreviewSound(sound);
    }
  }
  for (const entry of preview.layers ?? []) stopPreviewSound(entry.sound);
  preview.layers = [];
}

export async function startGmPlaylistPreview(playlist, master, env = {}) {
  const preview = env.preview ?? { game: env.game ?? globalThis.game, sources: new Set(), cancelled: false, layers: /** @type {{ layer: object, sound: object }[]} */ ([]) };
  if (!playlist) return preview;
  const AudioHelper = env.AudioHelper ?? globalThis.foundry?.audio?.AudioHelper ?? globalThis.AudioHelper;
  if (typeof AudioHelper?.play !== "function") return preview;
  const gain = clampVolume(master, 1);
  for (const layer of playlistSounds(playlist)) {
    const src = playlistLayerPath(layer);
    if (!src) continue;
    if (preview.cancelled) break;
    preview.sources.add(src);
    const registryId = registerAudio({ kind: "playlist-preview", src, status: "loading", key: playlist.id ?? null });
    (preview.registryIds ??= new Set()).add(registryId);
    const finish = (status, detail) => {
      finishAudio(registryId, status, detail);
      preview.registryIds.delete(registryId);
    };
    const base = Number(layer?.volume);
    const volume = Number.isFinite(base) ? Math.max(0, Math.min(1, base * gain)) : gain;
    const channel = typeof layer?.channel === "string" && layer.channel.trim() ? layer.channel.trim() : "environment";
    try {
      const sound = await Promise.resolve(AudioHelper.play({
        src,
        channel,
        volume,
        loop: Boolean(layer?.repeat),
        autoplay: true,
      }, false));
      if (preview.cancelled) {
        finish("stopped", "GM preview cancelled during loading");
        stopPreviewSound(sound);
      } else if (sound) {
        updateAudio(registryId, { status: "playing", soundId: sound.id ?? null });
        preview.layers.push({ layer, sound });
        for (const [event, status] of [["end", "ended"], ["stop", "stopped"], ["error", "failed"]]) {
          try { sound.addEventListener?.(event, () => finish(status, "GM preview " + event), { once: true }); }
          catch { /* Some Foundry sound versions do not support event listeners. */ }
        }
        if (sound.failed === true) finish("failed", "GM preview failed to load");
      } else finish("failed", "Foundry returned no preview sound");
    } catch (err) {
      finish("failed", err instanceof Error ? err.message : String(err));
      console.warn("amba-bridge | journal playlist preview", err);
    }
  }
  return preview;
}

function isElement(value) {
  return Boolean(value && value.nodeType === 1 && typeof value.querySelector === "function");
}

export function sheetElement(app) {
  const element = app?.element;
  if (isElement(element)) return element;
  if (isElement(element?.[0])) return element[0];
  if (isElement(app?._element?.[0])) return app._element[0];
  return isElement(app?.window?.header) ? app.window.header : null;
}

export function mountAmbientVolumeSlider(root, { volume, onInput } = {}) {
  const header = root?.querySelector?.(".window-header")
    ?? (root?.classList?.contains?.("window-header") ? root : null);
  if (!header) return null;
  const doc = header.ownerDocument;
  let label = header.querySelector(`:scope > .${SLIDER}`);
  if (!label) {
    label = doc.createElement("label");
    label.className = SLIDER;
    label.title = "Ambient volume";
    label.style.cssText = "display:inline-flex;align-items:center;gap:0.35em;margin-left:auto;margin-right:0.35em;font-size:0.8em;cursor:pointer";
    const input = doc.createElement("input");
    input.type = "range";
    input.min = "0";
    input.max = "1";
    input.step = "0.05";
    input.setAttribute("aria-label", "Ambient volume");
    input.style.width = "7em";
    input.addEventListener("pointerdown", (event) => event.stopPropagation());
    input.addEventListener("input", () => onInput?.(Number(input.value)));
    label.append("Ambient", input);
    const close = header.querySelector(".header-button.control.close, [data-action='close'], .close");
    if (close) header.insertBefore(label, close);
    else header.append(label);
  }
  const input = label.querySelector("input");
  if (input && doc.activeElement !== input) input.value = String(clampVolume(volume, 1));
  return label;
}

export function isGmUser(env = {}) {
  return Boolean((env.game ?? globalThis.game)?.user?.isGM);
}

export function journalEntryFromSheet(app) {
  return app?.document ?? app?.object ?? null;
}

export function isJournalEntrySheet(app) {
  if (!app) return false;
  const entry = journalEntryFromSheet(app);
  if (entry?.documentName === "JournalEntry") return true;
  const name = String(app.constructor?.name ?? "");
  return name === "JournalEntrySheet" || name === "JournalSheet";
}

export function playlistIdForJournal(entry) {
  const flagged = entry?.getFlag?.(FLAG_SCOPE, "playlistId") ?? entry?.flags?.[FLAG_SCOPE]?.playlistId;
  return flagged ? String(flagged) : null;
}

export function findPlaylist(playlistId, env = {}) {
  if (!playlistId) return null;
  const playlists = env.playlists ?? env.game?.playlists ?? globalThis.game?.playlists;
  if (!playlists) return null;
  if (typeof playlists.get === "function") {
    const found = playlists.get(playlistId);
    if (found) return found;
  }
  const list = Array.isArray(playlists) ? playlists : (playlists.contents ?? []);
  return list.find((playlist) => playlist?.id === playlistId) ?? null;
}

export function isPlaylistPlaying(playlist) {
  return Boolean(playlist?.playing);
}

function ambaPlaylistFlags(playlist) {
  return playlist?.flags?.[FLAG_SCOPE] ?? {};
}

/** Published encounter soundscapes. Match container id or the prototype flag from playlist push. */
export function listAmbaContainerPlaylists(game = globalThis.game) {
  const list = game?.playlists?.contents ?? Array.from(game?.playlists?.values?.() ?? []);
  return list.filter((playlist) => {
    const flags = ambaPlaylistFlags(playlist);
    const containerId = playlist?.getFlag?.(FLAG_SCOPE, "containerId") ?? flags.containerId;
    const prototype = playlist?.getFlag?.(FLAG_SCOPE, "prototype") ?? flags.prototype;
    return (typeof containerId === "string" && containerId.length > 0) || prototype === true;
  });
}

function playlistSoundPath(layer) {
  const path = layer?.path ?? layer?.src;
  return typeof path === "string" ? path : "";
}

/** Foundry can leave a stale Howler stop promise pending forever. Cleanup must
 * never hold a journal-pin movement lock open while waiting on one sound. */
async function stopAudioWithTimeout(stop, timeoutMs = 1500) {
  if (typeof stop !== "function") return;
  const attempt = Promise.resolve().then(stop).catch(() => undefined);
  await Promise.race([
    attempt,
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/**
 * End every AMBA encounter playlist on the table.
 * Playlist#stopAll only updates sounds that still have playing:true. A second
 * playAll then starts another copy while the old audio node keeps going, so
 * the Currently Playing list stacks. Force every layer off and stop live nodes
 * whose source is one of those layers.
 */
export async function stopAllAmbaContainerPlaylists(game = globalThis.game) {
  const playlists = listAmbaContainerPlaylists(game);
  const paths = new Set();
  for (const playlist of playlists) {
    const sounds = playlistSounds(playlist);
    for (const layer of sounds) {
      const path = playlistSoundPath(layer);
      if (path) paths.add(path);
      await stopAudioWithTimeout(layer?.sound?.stop?.bind(layer?.sound));
    }
    const ids = sounds.map((layer) => layer?.id).filter(Boolean);
    const update = typeof playlist.updateEmbeddedDocuments === "function"
      ? playlist.updateEmbeddedDocuments.bind(playlist)
      : null;
    if (ids.length && typeof update === "function") {
      try {
        await update("PlaylistSound", ids.map((_id) => ({ _id, playing: false })));
      } catch (err) {
        console.warn("amba-bridge | stop AMBA playlist sounds", playlist?.id ?? playlist?.name, err);
      }
    }
    const stopAll = typeof playlist.stopAll === "function" ? playlist.stopAll.bind(playlist) : null;
    if (typeof stopAll === "function") {
      await stopAudioWithTimeout(stopAll);
    }
  }
  const playing = game?.audio?.playing?.values?.() ?? [];
  for (const sound of playing) {
    const src = typeof sound?.src === "string" ? sound.src : "";
    if (!src || ![...paths].some((path) => src === path || src.endsWith(path))) continue;
    await stopAudioWithTimeout(sound.stop?.bind(sound));
  }
  for (const sound of cancelPendingAudio(game, (candidate) => {
    const src = typeof candidate?.src === "string" ? candidate.src : "";
    return Boolean(src && [...paths].some((path) => src === path || src.endsWith(path)));
  })) {
    await stopAudioWithTimeout(sound.stop?.bind(sound));
  }
}

/**
 * Decide what to do when a journal sheet is opened or brought to the front.
 * alreadyPlaying playlists the GM started by hand are left unclaimed.
 */
export function planJournalPlaylistShow({ isGM, playlistId, startedId, alreadyPlaying } = {}) {
  if (!isGM || !playlistId) return { action: "none" };
  if (startedId === playlistId) return { action: "none" };
  if (alreadyPlaying && startedId !== playlistId) return { action: "none" };
  if (startedId && startedId !== playlistId) return { action: "switch", stopId: startedId, startId: playlistId };
  return { action: "start", startId: playlistId };
}

/** Stop only the playlist this controller started, and only for the closing journal. */
export function planJournalPlaylistClose({ isGM, playlistId, startedId } = {}) {
  if (!isGM || !startedId || startedId !== playlistId) return { action: "none" };
  return { action: "stop", stopId: startedId };
}

/** Canvas, chat, actor sheets, and non-playlist journals must not stop playback. */
export function planForeignFocus() {
  return { action: "none" };
}

export async function applyJournalPlaylistPlan(plan, state, env = {}) {
  const next = state ?? { startedId: null, preview: { game: env.game ?? globalThis.game, sources: new Set(), cancelled: false, layers: [] } };
  if (!next.preview) next.preview = { game: env.game ?? globalThis.game, sources: new Set(), cancelled: false, layers: [] };
  if (!plan || plan.action === "none") return next;
  if ((plan.action === "stop" || plan.action === "switch") && plan.stopId && plan.stopId === next.startedId) {
    stopGmPlaylistPreview(next.preview);
    next.startedId = null;
  }
  if ((plan.action === "start" || plan.action === "switch") && plan.startId) {
    if (plan.action === "switch") stopGmPlaylistPreview(next.preview);
    const playlist = findPlaylist(plan.startId, env);
    if (playlist && !isPlaylistPlaying(playlist)) {
      const preview = { game: env.game ?? globalThis.game, sources: new Set(), cancelled: false, layers: [] };
      next.preview = preview;
      next.startedId = plan.startId;
      await startGmPlaylistPreview(playlist, readAmbientVolume(env.game), { ...env, preview });
      if (next.preview !== preview || preview.cancelled) return next;
    }
    next.startedId = plan.startId;
    applyGmPlaylistPreviewVolume(next.preview, readAmbientVolume(env.game));
  }
  return next;
}

export function createJournalPlaylistController(env = {}) {
  const state = { startedId: null, preview: { game: env.game ?? globalThis.game, sources: new Set(), cancelled: false, layers: [] } };

  async function shown(app) {
    if (!isGmUser(env) || !isJournalEntrySheet(app)) return;
    const playlistId = playlistIdForJournal(journalEntryFromSheet(app));
    const playlist = findPlaylist(playlistId, env);
    const plan = planJournalPlaylistShow({
      isGM: true,
      playlistId,
      startedId: state.startedId,
      alreadyPlaying: isPlaylistPlaying(playlist),
    });
    await applyJournalPlaylistPlan(plan, state, env);
  }

  async function closed(app) {
    if (!isGmUser(env) || !isJournalEntrySheet(app)) return;
    const playlistId = playlistIdForJournal(journalEntryFromSheet(app));
    const plan = planJournalPlaylistClose({ isGM: true, playlistId, startedId: state.startedId });
    await applyJournalPlaylistPlan(plan, state, env);
  }

  function attachFrontListeners(app) {
    if (!app || app._ambaJournalPlaylistFront) return;
    app._ambaJournalPlaylistFront = true;
    if (typeof app.bringToFront === "function") {
      const original = app.bringToFront.bind(app);
      app.bringToFront = (...args) => {
        const result = original(...args);
        void shown(app);
        return result;
      };
    }
    const element = app.element instanceof HTMLElement
      ? app.element
      : app.element?.[0] ?? app._element?.[0];
    if (element && typeof element.addEventListener === "function" && !element._ambaJournalPlaylistFocus) {
      element._ambaJournalPlaylistFocus = true;
      element.addEventListener("pointerdown", () => { void shown(app); });
    }
  }

  function mountVolume(app) {
    const root = sheetElement(app);
    if (!isGmUser(env) || !isJournalEntrySheet(app) || !root) return;
    const playlistId = playlistIdForJournal(journalEntryFromSheet(app));
    if (!playlistId) {
      root.querySelector?.(`.${SLIDER}`)?.remove();
      return;
    }
    const playlist = findPlaylist(playlistId, env);
    const volume = readAmbientVolume(env.game);
    if (state.startedId === playlistId && state.preview?.layers?.length) {
      applyGmPlaylistPreviewVolume(state.preview, volume);
    } else {
      applyPlaylistMasterVolume(playlist, volume);
    }
    mountAmbientVolumeSlider(root, {
      volume,
      onInput: (value) => {
        void writeAmbientVolume(env.game, value);
        if (state.startedId === playlistId && state.preview?.layers?.length) {
          applyGmPlaylistPreviewVolume(state.preview, value);
        } else {
          applyPlaylistMasterVolume(playlist, value);
        }
      },
    });
  }

  function onRender(app) {
    attachFrontListeners(app);
    mountVolume(app);
    return shown(app);
  }

  function register(hooks = env.Hooks ?? globalThis.Hooks) {
    registerAmbientVolumeSetting(env.game ?? globalThis.game);
    if (!hooks?.on) return;
    for (const hook of ["renderJournalEntrySheet", "renderJournalSheet"]) {
      hooks.on(hook, (app) => { void onRender(app); });
    }
    for (const hook of ["closeJournalEntrySheet", "closeJournalSheet"]) {
      hooks.on(hook, (app) => { void closed(app); });
    }
    hooks.on("closeApplicationV2", (app) => {
      if (isJournalEntrySheet(app)) void closed(app);
    });
    hooks.on("renderApplicationV2", (app) => {
      if (isJournalEntrySheet(app)) void onRender(app);
    });
  }

  return { state, shown, closed, onRender, attachFrontListeners, register, planForeignFocus };
}

export function registerJournalPlaylistHooks(env = {}) {
  const controller = createJournalPlaylistController(env);
  controller.register();
  return controller;
}
