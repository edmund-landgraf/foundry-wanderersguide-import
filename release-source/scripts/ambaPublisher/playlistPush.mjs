function sameBase(left, right) {
  return String(left ?? "").replace(/\/+$/, "") === String(right ?? "").replace(/\/+$/, "");
}

export async function pullPlaylistPushes(baseUrl, pickup, fetchImpl = globalThis.fetch) {
  if (!pickup?.jobId || !pickup?.token || !sameBase(pickup.baseUrl, baseUrl)) return [];
  const url = `${String(baseUrl ?? "").replace(/\/$/, "")}/api/foundry/playlist-pushes?jobId=${encodeURIComponent(pickup.jobId)}`;
  const res = await fetchImpl(url, { headers: { "x-amba-foundry-job-token": pickup.token } });
  if (!res.ok) {
    const error = new Error(`Playlist pickup failed (${res.status})`);
    error.status = res.status;
    throw error;
  }
  const body = await res.json();
  return Array.isArray(body?.pushes) ? body.pushes : [];
}

/** Foundry PlaylistSound paths. Query-only stream URLs are not audio files. */
const AUDIO_FILE = /\.(?:mp3|ogg|oga|wav|flac|webm|m4a|mp4|opus|aac)$/i;

function audioPathname(path) {
  if (/^https:\/\//i.test(path)) {
    try { return new URL(path).pathname; } catch { return ""; }
  }
  return path.split("?")[0].split("#")[0];
}

/** No javascript:/data:/file: URLs, protocol-relative paths, ../ file traversal, or non-audio files. */
export function allowedPlaylistPath(value) {
  const path = String(value ?? "").trim();
  if (!path || /[\x00-\x1f\x7f\\]/.test(path) || path.startsWith("//")) return false;
  if (/^https:\/\/[^\s]+$/i.test(path)) return AUDIO_FILE.test(audioPathname(path));
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || /[?#]/.test(path)) return false;
  if (!/^\/?[a-z\d_.%() +@/-]+$/i.test(path)) return false;
  // Do not permit encoded traversal or encoded path separators either.
  try {
    let decoded = path;
    while (/%[0-9a-f]{2}/i.test(decoded)) {
      if (/%(?:2f|5c)/i.test(decoded)) return false;
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
    return !decoded.split("/").includes("..") && !/[\\\x00-\x1f\x7f?#]/.test(decoded) && !decoded.startsWith("//") && AUDIO_FILE.test(audioPathname(decoded));
  } catch { return false; }
}

function sourceSnapshot(sound) {
  return {
    name: String(sound.name ?? ""), path: String(sound.path ?? ""),
    volume: Number(sound.volume), repeat: Boolean(sound.repeat),
    channel: String(sound.channel ?? "environment"),
    description: String(sound.description ?? ""),
  };
}

/** Upgrade http previews to https, matching the in-app Freesound player. */
export function httpsMediaUrl(url) {
  const path = String(url ?? "").trim();
  return path.startsWith("http://") ? `https://${path.slice("http://".length)}` : path;
}

export function playlistSoundData(sound) {
  const path = httpsMediaUrl(sound?.path);
  if (!allowedPlaylistPath(path)) return null;
  const volume = sound.volume == null ? 0.5 : Number(sound.volume);
  if (!Number.isFinite(volume)) return null;
  const data = {
    name: String(sound.name || "Layer").slice(0, 80),
    path, volume: Math.max(0, Math.min(1, volume)),
    repeat: Boolean(sound.repeat),
    channel: "environment",
    description: String(sound.description || ""),
  };
  const layerKey = String(sound.layerKey || `path:${path}`).slice(0, 240);
  return { ...data, flags: { "amba-bridge": { layerKey, source: sourceSnapshot(data) } } };
}

/**
 * Update AMBA-owned sound fields only while they still match the last published
 * snapshot. Do not delete unknown or GM-edited sounds, even if AMBA removes them.
 * An untracked legacy sound is adopted conservatively on first update.
 */
export function planPlaylistSoundUpdate(current, desired) {
  const owned = current?.flags?.["amba-bridge"] ?? {};
  const prior = owned.source;
  const desiredSource = desired.flags["amba-bridge"].source;
  // Legacy layers have no known last-applied values. Treat the first requested
  // source as their baseline; differences are GM overrides, not AMBA ownership.
  const source = prior && typeof prior === "object" ? prior : desiredSource;
  const nextSource = { ...source };
  const currentSource = sourceSnapshot(current);
  const patch = { _id: current.id };
  if (prior && typeof prior === "object") {
    for (const field of ["name", "path", "volume", "repeat", "channel", "description"]) {
      if (currentSource[field] === source[field] && currentSource[field] !== desired[field]) {
        patch[field] = desired[field];
        nextSource[field] = desired[field];
      }
      // Retain the last actually applied value for any GM override, even when
      // a later AMBA push happens to request the same value as the override.
    }
  }
  const layerKey = desired.flags["amba-bridge"].layerKey;
  if (!prior || owned.layerKey !== layerKey || Object.keys(nextSource).some(field => nextSource[field] !== source[field])) {
    patch["flags.amba-bridge"] = { ...owned, layerKey, source: nextSource };
  }
  return patch;
}

/**
 * Rename an AMBA-owned playlist only while its live name still matches the last
 * published snapshot. Leave a GM rename alone. A playlist with no snapshot is
 * adopted conservatively on first update.
 */
export function planPlaylistDocumentUpdate(current, desiredName) {
  const name = String(desiredName || "AMBA Soundscape").slice(0, 100);
  const owned = current?.flags?.["amba-bridge"] ?? {};
  const prior = owned.source;
  const hasPrior = prior && typeof prior === "object" && typeof prior.name === "string";
  const patch = {};
  if (!hasPrior) {
    patch["flags.amba-bridge"] = { ...owned, source: { ...(prior && typeof prior === "object" ? prior : {}), name } };
    return patch;
  }
  if (current?.name === prior.name && current?.name !== name) {
    patch.name = name;
    patch["flags.amba-bridge"] = { ...owned, source: { ...prior, name } };
  }
  return patch;
}

function playlistFolderId(playlist) {
  const folder = playlist?.folder;
  if (!folder) return null;
  return typeof folder === "string" ? folder : (folder.id ?? null);
}

/**
 * File an AMBA playlist only while it is at the root or still in the last folder
 * the Bridge assigned. Leave a GM-moved playlist alone.
 */
export function planPlaylistFolderUpdate(current, desiredFolderId) {
  const desired = desiredFolderId ? String(desiredFolderId) : null;
  if (!desired) return {};
  const owned = current?.flags?.["amba-bridge"] ?? {};
  const prior = owned.source;
  const priorFolder = prior && typeof prior === "object" && prior.folder ? String(prior.folder) : null;
  const live = playlistFolderId(current);
  const atRoot = !live;
  const stillAssigned = Boolean(priorFolder && live === priorFolder);
  if (!atRoot && !stillAssigned) return {};
  if (live === desired && priorFolder === desired) return {};
  const patch = {};
  if (live !== desired) patch.folder = desired;
  patch["flags.amba-bridge"] = { ...owned, source: { ...(prior && typeof prior === "object" ? prior : {}), folder: desired } };
  return patch;
}

async function resolvePlaylistFolderId(push, env = {}) {
  if (push?.folder) return String(push.folder);
  const path = Array.isArray(push?.folderPath) ? push.folderPath : [];
  if (!path.length || typeof env.folderForPath !== "function") return undefined;
  const folder = await env.folderForPath("Playlist", path);
  return folder?.id;
}

function mergePlaylistPatches(current, namePatch, folderPatch) {
  const patch = { ...namePatch, ...folderPatch };
  if (namePatch["flags.amba-bridge"] || folderPatch["flags.amba-bridge"]) {
    const owned = current?.flags?.["amba-bridge"] ?? {};
    patch["flags.amba-bridge"] = {
      ...owned,
      ...(namePatch["flags.amba-bridge"] ?? {}),
      ...(folderPatch["flags.amba-bridge"] ?? {}),
      source: {
        ...(owned.source && typeof owned.source === "object" ? owned.source : {}),
        ...(namePatch["flags.amba-bridge"]?.source ?? {}),
        ...(folderPatch["flags.amba-bridge"]?.source ?? {}),
      },
    };
  }
  return patch;
}

/**
 * Foundry v14 SIMULTANEOUS playlists start with Playlist#playAll.
 * play:true is ignored by older module copies that never received this hook.
 */
async function maybeStartPlayback(push, playlist, env = {}) {
  if (push?.play !== true || !playlist || playlist.skipped) return playlist;
  const playAll = typeof env.playAll === "function"
    ? env.playAll
    : (typeof playlist.playAll === "function" ? playlist.playAll.bind(playlist) : null);
  if (typeof playAll !== "function") {
    const message = "AMBA staged the playlist but could not start playback.";
    const notify = env.notify ?? globalThis.ui?.notifications?.warn;
    if (typeof notify === "function") notify(message);
    else console.warn("amba-bridge |", message);
    return playlist;
  }
  await playAll();
  return playlist;
}

/**
 * Incrementally creates/updates sounds on one AMBA-owned Playlist per container.
 * Both the GM polling runtime and manual GM entrypoint use this same safe path.
 */
export async function applyPlaylistPush(push, env = {}) {
  const Playlist = env.Playlist ?? globalThis.foundry?.documents?.Playlist ?? globalThis.CONFIG?.Playlist?.documentClass ?? globalThis.Playlist;
  const playlists = env.playlists ?? globalThis.game?.playlists;
  const modes = env.PLAYLIST_MODES ?? globalThis.foundry?.CONST?.PLAYLIST_MODES ?? globalThis.CONST?.PLAYLIST_MODES ?? {};
  const mode = modes.SIMULTANEOUS ?? 2;
  const containerId = String(push?.containerId ?? "").trim();
  if (!containerId || typeof Playlist?.create !== "function") return null;
  const requested = Array.isArray(push?.sounds) ? push.sounds : [];
  const soundList = requested.map(playlistSoundData).filter(Boolean);
  const skipped = requested.length - soundList.length;
  if (skipped > 0) {
    const message = `AMBA skipped ${skipped} playlist sound${skipped === 1 ? "" : "s"} without an audio file extension (.mp3, .ogg, .wav, and similar).`;
    const notify = env.notify ?? globalThis.ui?.notifications?.warn;
    if (typeof notify === "function") notify(message);
    else console.warn("amba-bridge |", message);
  }
  const sounds = [...new Map(soundList.map((sound) => [sound.flags["amba-bridge"].layerKey, sound])).values()];
  // Nothing playable is still a completed delivery. Leaving it unacknowledged retries the error forever.
  if (!sounds.length) {
    // Stage-only deliveries still complete so they can be ACKed. play:true must
    // not be reported as a successful start when every sound was skipped.
    return push?.play === true ? { skipped: true, played: false } : { skipped: true };
  }
  const playlistName = String(push.name || "AMBA Soundscape").slice(0, 100);
  const folderId = await resolvePlaylistFolderId(push, env);
  const flags = { "amba-bridge": { containerId, prototype: true, source: { name: playlistName, ...(folderId ? { folder: folderId } : {}) } } };
  const existing = playlists?.find?.((playlist) => playlist.getFlag?.("amba-bridge", "containerId") === containerId);
  if (existing) {
    const current = existing.sounds?.contents ?? existing.sounds ?? [];
    const keyed = new Map();
    for (const sound of current) {
      const owned = sound?.flags?.["amba-bridge"];
      if (!owned || typeof owned.layerKey !== "string") continue;
      const key = owned.layerKey || `path:${sound.path}`;
      // Ambiguous legacy duplicates are left untouched, not arbitrarily edited.
      keyed.set(key, keyed.has(key) ? null : sound);
    }
    // Foundry v14 can drop PlaylistSound flags. Adopt a unique untagged sound
    // by path, then by name, so republish updates it instead of adding a copy.
    const claimed = new Set([...keyed.values()].filter(Boolean));
    for (const desired of sounds) {
      const layerKey = desired.flags["amba-bridge"].layerKey;
      if (keyed.has(layerKey)) continue;
      const untagged = current.filter((sound) => !claimed.has(sound) && !sound?.flags?.["amba-bridge"]?.layerKey && !Object.keys(sound?.flags ?? {}).length);
      const byPath = untagged.filter((sound) => sound.path === desired.path);
      const byName = untagged.filter((sound) => sound.name === desired.name);
      if (byPath.length > 1 || (byPath.length === 0 && byName.length > 1)) {
        keyed.set(layerKey, null);
        continue;
      }
      const match = byPath.length === 1 ? byPath[0] : byName.length === 1 ? byName[0] : undefined;
      if (match) {
        keyed.set(layerKey, match);
        claimed.add(match);
      }
    }
    const updates = [];
    const additions = [];
    for (const desired of sounds) {
      const known = keyed.get(desired.flags["amba-bridge"].layerKey);
      if (!keyed.has(desired.flags["amba-bridge"].layerKey)) additions.push(desired);
      else if (known?.id) {
        const patch = planPlaylistSoundUpdate(known, desired);
        if (Object.keys(patch).length > 1) updates.push(patch);
      }
    }
    if (updates.length && typeof existing.updateEmbeddedDocuments === "function") {
      await existing.updateEmbeddedDocuments("PlaylistSound", updates);
    }
    if (additions.length && typeof existing.createEmbeddedDocuments === "function") {
      await existing.createEmbeddedDocuments("PlaylistSound", additions);
    }
    // Rename or refile only when the live values still match the last applied snapshot.
    const namePatch = planPlaylistDocumentUpdate(existing, playlistName);
    const folderPatch = planPlaylistFolderUpdate(existing, folderId);
    const patch = mergePlaylistPatches(existing, namePatch, folderPatch);
    if (Object.keys(patch).length && typeof existing.update === "function") {
      await existing.update(patch);
      if (patch.name != null) assignPlain(existing, "name", patch.name);
      if (patch.folder != null) assignPlain(existing, "folder", patch.folder);
      if (patch["flags.amba-bridge"]) {
        assignPlain(existing, "flags", { ...(existing.flags ?? {}), "amba-bridge": patch["flags.amba-bridge"] });
      }
    }
    // Keep playback mode, sound order, and GM-created layers intact.
    return maybeStartPlayback(push, existing, env);
  }
  const created = await Playlist.create({ name: playlistName, mode, flags, sounds, ...(folderId ? { folder: folderId } : {}) });
  const playlist = (Array.isArray(created) ? created[0] : created) ?? null;
  return maybeStartPlayback(push, playlist, env);
}

function assignPlain(target, key, value) {
  if (!target || typeof target !== "object") return;
  const desc = Object.getOwnPropertyDescriptor(target, key) ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target) ?? {}, key);
  if (desc && desc.writable === false) return;
  if (desc && typeof desc.get === "function" && typeof desc.set !== "function") return;
  try { target[key] = value; } catch { /* sealed Foundry document */ }
}
