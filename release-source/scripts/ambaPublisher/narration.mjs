/**
 * Foundry V14: right-click an AMBA read-aloud chat message to select one AMBA
 * cloud voice. The paired GM generates a single MP3 and broadcasts the SAME
 * recording to all clients; no per-player SpeechSynthesis voices are used.
 */
import { narrationArtSource, openReadAloudArt, shareReadAloudArt } from "./chatPush.mjs";
import { cancelPendingAudio, pendingAudioSounds } from "../audioCleanup.mjs";
import { finishAudio, registerAudio, updateAudio } from "../audioRegistry.mjs";

const MODULE_ID = "amba-bridge";
const DEFAULT_VOICE = "en-US-AriaNeural";
const RATES = [0.5, 0.75, 0.875, 1, 1.125, 1.25, 1.5];

let playing = null; // { src, sound } on the local client
let pending = null; // { key, controller }; identity guards late async results
let idleWaiters = [];

function audioTrace(message, details = {}, level = "regular") {
  let configured = "regular";
  try { configured = game.settings?.get?.(MODULE_ID, "audioLogLevel") || "regular"; } catch { /* init has not registered settings yet */ }
  if (configured === "off" || (level === "extensive" && configured !== "extensive")) return;
  const user = globalThis.game?.user;
  console.info("amba-bridge | audio", new Date().toISOString(), message, {
    userId: user?.id ?? null,
    userName: user?.name ?? null,
    isGM: user?.isGM === true,
    ...details,
  });
}

export function getNarrationState() {
  return pending ? { status: "generating", key: pending.key }
    : playing ? { status: "playing", key: playing.key }
    : { status: "idle", key: null };
}

function notifyState() {
  const state = getNarrationState();
  globalThis.Hooks?.callAll?.("ambaBridgeNarrationState", state);
  if (state.status !== "idle") return;
  const waiting = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiting) resolve();
}

/** Resolves when this client is not generating or playing narration. */
export function whenNarrationIdle() {
  if (getNarrationState().status === "idle") return Promise.resolve();
  return new Promise((resolve) => { idleWaiters.push(resolve); });
}

export function setNarrationPlaybackVolume(value) {
  const volume = Math.max(0, Math.min(1, Number(value)));
  if (!Number.isFinite(volume)) return null;
  if (playing?.sound) playing.sound.volume = volume;
  return volume;
}

function stopSound(sound) {
  audioTrace("stop requested", { src: sound?.src ?? null, playing: sound?.playing ?? null }, "extensive");
  try {
    Promise.resolve(sound?.stop?.()).catch(err => console.warn("amba-bridge | narration stop", err));
  } catch (err) { console.warn("amba-bridge | narration stop", err); }
}

function htmlEscape(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const PICKUP_STORAGE_KEY = "amba-bridge.readAloudPickup";

export function parseReadAloudPickup(raw) {
  if (typeof raw === "string" && raw.trim()) {
    try { raw = JSON.parse(raw); } catch { return {}; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw;
}

/** Foundry client Object settings are dropped on some world reloads. Mirror the pairing in this browser. */
export function readAloudPickup(game = globalThis.game) {
  const fromSetting = parseReadAloudPickup(game?.settings?.get?.(MODULE_ID, "readAloudPickup"));
  if (fromSetting.jobId && fromSetting.token) return fromSetting;
  try {
    const backup = parseReadAloudPickup(globalThis.localStorage?.getItem(PICKUP_STORAGE_KEY));
    if (backup.jobId && backup.token) return backup;
  } catch { /* private browsing */ }
  return fromSetting;
}

export async function saveReadAloudPickup(game, pickup) {
  const value = pickup?.jobId && pickup?.token
    ? { baseUrl: pickup.baseUrl ?? "", jobId: pickup.jobId, token: pickup.token }
    : {};
  if (typeof game?.settings?.set === "function") await game.settings.set(MODULE_ID, "readAloudPickup", value);
  try {
    if (value.jobId) globalThis.localStorage?.setItem(PICKUP_STORAGE_KEY, JSON.stringify(value));
    else globalThis.localStorage?.removeItem(PICKUP_STORAGE_KEY);
  } catch { /* private browsing */ }
  return value;
}

/** Put a browser backup back into Foundry settings before anything tries to narrate. */
export async function restoreReadAloudPickup(game = globalThis.game) {
  const fromSetting = parseReadAloudPickup(game?.settings?.get?.(MODULE_ID, "readAloudPickup"));
  if (fromSetting.jobId && fromSetting.token) {
    try { globalThis.localStorage?.setItem(PICKUP_STORAGE_KEY, JSON.stringify({
      baseUrl: fromSetting.baseUrl ?? "", jobId: fromSetting.jobId, token: fromSetting.token,
    })); } catch { /* private browsing */ }
    return fromSetting;
  }
  let backup = {};
  try { backup = parseReadAloudPickup(globalThis.localStorage?.getItem(PICKUP_STORAGE_KEY)); } catch { /* private browsing */ }
  if (backup.jobId && backup.token) return saveReadAloudPickup(game, backup);
  return {};
}

const playerNarrationHosts = new Set();

export function notePlayerNarrationHost(userId, paired) {
  if (typeof userId !== "string" || !userId) return;
  if (paired) playerNarrationHosts.add(userId);
  else playerNarrationHosts.delete(userId);
}

export function resetPlayerNarrationHosts() {
  playerNarrationHosts.clear();
}

/** The active GM drives pins. With no GM online, the paired player with the lowest user id does. */
export function clientDrivesJournalPins(game = globalThis.game) {
  const user = game?.user;
  if (!user?.id) return false;
  if (user.isActiveGM) return true;
  if (user.isGM || game?.users?.activeGM) return false;
  const pickup = readAloudPickup(game);
  if (!pickup?.jobId || !pickup?.token) return false;
  const ids = new Set(playerNarrationHosts);
  ids.add(user.id);
  return [...ids].sort()[0] === user.id;
}

/** Any GM may request narration. A player may only while they are the pin driver. */
export function clientMayRequestNarration(game = globalThis.game) {
  if (game?.user?.isGM) return true;
  return clientDrivesJournalPins(game);
}

export function announcePlayerNarrationHost(game = globalThis.game) {
  const user = game?.user;
  if (!user?.id || user.isGM) return;
  const pickup = readAloudPickup(game);
  const paired = Boolean(pickup?.jobId && pickup?.token) && !game?.users?.activeGM;
  notePlayerNarrationHost(user.id, paired);
  game.socket?.emit?.(`module.${MODULE_ID}`, { type: "player-narration-host", paired });
}

function pairedServer() {
  const pickup = readAloudPickup();
  if (!pickup?.jobId || !pickup?.token) throw new Error("Reconnect to AMBA to narrate. The adventure already in this world does not need that connection.");
  const base = game.settings.get(MODULE_ID, "ambaBaseUrl");
  if (!base || String(base).replace(/\/+$/, "") !== String(pickup.baseUrl ?? "").replace(/\/+$/, ""))
    throw new Error("The selected AMBA server does not match the saved pairing. Reconnect to AMBA.");
  const origin = new URL(base);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash)
    throw new Error("Invalid AMBA server address.");
  if (origin.pathname !== "/") throw new Error("AMBA server must be an origin, not an API path.");
  return { base: origin.origin, jobId: pickup.jobId, token: pickup.token };
}

function chatMessage(element) {
  const root = element?.closest?.("[data-message-id]") ?? element?.[0]?.closest?.("[data-message-id]");
  const id = root?.dataset?.messageId;
  return id ? game.messages?.get?.(id) : null;
}

export function readAloudMessageText(message) {
  if (!message || message.whisper?.length || message.blind) return "";
  const flags = message?.flags?.[MODULE_ID];
  if (typeof flags?.readAloudText === "string" && flags.readAloudText.trim()) return flags.readAloudText;
  // Compatibility with previously pushed cards, which did not have structured flags.
  const html = String(message?.content ?? "");
  if (!html.includes("amba-read-aloud") || typeof DOMParser === "undefined") return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  return doc.querySelector(".amba-read-aloud-body")?.textContent?.trim() ?? "";
}

/** Image on a pushed read-aloud card. Chat-card Read Aloud uses this so players get the popout with the speech. */
export function readAloudMessageArt(message) {
  if (!message || message.whisper?.length || message.blind) return null;
  const html = String(message?.content ?? "");
  if (!html.includes("amba-chat-image") || typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const src = narrationArtSource(doc.querySelector("img.amba-chat-image")?.getAttribute("src") || "");
  if (!src) return null;
  const flags = message?.flags?.[MODULE_ID];
  const title = (typeof flags?.readAloudTitle === "string" && flags.readAloudTitle.trim())
    || doc.querySelector(".amba-read-aloud-title")?.textContent?.trim()
    || "Background art";
  return { src, title };
}

function isAmbaNarrationUrl(src) {
  try {
    const url = new URL(src);
    return /^\/api\/foundry\/narrations\/[0-9a-f]{48}\.mp3$/.test(url.pathname)
      && !url.search && !url.hash && ["http:", "https:"].includes(url.protocol);
  } catch { return false; }
}

function narrationPathKey(src) {
  if (!src || !isAmbaNarrationUrl(src)) return "";
  try {
    return new URL(src).pathname;
  } catch {
    return "";
  }
}

function narrationSrcMatches(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = narrationPathKey(left);
  const b = narrationPathKey(right);
  return Boolean(a && a === b);
}

function clearCompletionWatch(clip) {
  if (!clip) return;
  if (clip.watchPoll != null) {
    clearInterval(clip.watchPoll);
    clip.watchPoll = null;
  }
  if (clip.watchTimeout != null) {
    clearTimeout(clip.watchTimeout);
    clip.watchTimeout = null;
  }
  if (clip.watch != null) {
    clearInterval(clip.watch);
    clearTimeout(clip.watch);
    clip.watch = null;
  }
}

/** Player-only pin narration: end by duration, then stop the broadcast on every client. */
async function waitForPlayersNarration(clip, sound) {
  const duration = await loadedDuration(sound);
  const waitMs = duration > 0 ? Math.min(duration, 15 * 60 * 1000) : 60000;
  audioTrace("waiting for player narration", { src: clip.src, durationMs: duration, timeoutMs: waitMs, localVolume: sound?.volume ?? null, localPlaying: sound?.playing ?? null }, "extensive");
  await new Promise((resolve) => {
    let finished = false;
    const complete = () => {
      if (finished) return;
      finished = true;
      clearCompletionWatch(clip);
      audioTrace("player narration completed", { src: clip.src, localPlaying: sound?.playing ?? null, failed: sound?.failed ?? null }, "extensive");
      silenceAmbaNarration(clip.src);
      resolve();
    };
    for (const event of ["end", "stop", "error"]) {
      try { sound.addEventListener?.(event, complete, { once: true }); } catch { /* Sound API varies */ }
    }
    let seenPlaying = false;
    const startedAt = Date.now();
    clip.watchPoll = setInterval(() => {
      if (playing !== clip) {
        complete();
        return;
      }
      if (sound.playing === true) seenPlaying = true;
      // A GM autoplay rejection sets failed/playing false immediately. That must
      // not broadcast stop while other clients are still hearing the same clip.
      if (seenPlaying && sound.playing === false && Date.now() - startedAt >= waitMs) complete();
      else if (!seenPlaying && Date.now() - startedAt >= waitMs) complete();
    }, 500);
    clip.watchTimeout = setTimeout(complete, waitMs);
  });
}

function loadedDuration(sound) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const raw = Number(sound?.duration);
      // Howler reports seconds. A value past two hours is already milliseconds.
      const ms = raw > 7200 ? raw : raw * 1000;
      if (raw > 0 || Date.now() - start > 8000) resolve(raw > 0 ? ms : 0);
      else setTimeout(tick, 100);
    };
    tick();
  });
}

function stopLocalNarration(src, alreadyStopped = new Set()) {
  if (!src || !isAmbaNarrationUrl(src)) return;
  // A native Sound can appear both in our clip and Foundry's playing map.
  const clip = playing && narrationSrcMatches(playing.src, src) ? playing : null;
  const sounds = new Set();
  if (clip) {
    clearCompletionWatch(clip);
    if (clip.registryId) updateAudio(clip.registryId, { status: "stopping", detail: "stop requested" });
    for (const sound of clip.stoppedSounds) alreadyStopped.add(sound);
    if (clip.sound) sounds.add(clip.sound);
    playing = null;
  }
  for (const sound of game.audio?.playing?.values?.() ?? []) {
    if (narrationSrcMatches(sound?.src, src)) sounds.add(sound);
  }
  for (const sound of cancelPendingAudio(game, (candidate) => narrationSrcMatches(candidate?.src, src))) {
    sounds.add(sound);
  }
  for (const sound of sounds) {
    if (alreadyStopped.has(sound)) continue;
    alreadyStopped.add(sound);
    stopSound(sound);
  }
  if (clip) {
    for (const sound of alreadyStopped) clip.stoppedSounds.add(sound);
    if (clip.registryId) finishAudio(clip.registryId, clip.failure ? "failed" : "stopped", clip.failure ?? "stop requested");
    notifyState();
  }
}

function broadcastStop(src, alreadyStopped) {
  if (!src) return;
  audioTrace("broadcast stop", { src }, "extensive");
  stopLocalNarration(src, alreadyStopped);
  game.socket?.emit?.(`module.${MODULE_ID}`, { type: "narration-stop", src });
}

/** Stop every active AMBA narration MP3 on this client and tell other clients to stop the same clip. */
export function silenceAmbaNarration(primarySrc) {
  const targets = new Set();
  if (primarySrc && isAmbaNarrationUrl(primarySrc)) targets.add(primarySrc);
  if (playing?.src && isAmbaNarrationUrl(playing.src)) targets.add(playing.src);
  for (const sound of game.audio?.playing?.values?.() ?? []) {
    if (sound?.src && isAmbaNarrationUrl(sound.src)) targets.add(sound.src);
  }
  for (const sound of pendingAudioSounds()) {
    if (sound?.src && isAmbaNarrationUrl(sound.src)) targets.add(sound.src);
  }
  for (const src of targets) broadcastStop(src);
  if (!targets.size && playing?.src) broadcastStop(playing.src);
  audioTrace("silence requested", { primarySrc: primarySrc ?? null, targetCount: targets.size }, "extensive");
}

// Scope every event and fallback timer to the exact clip. An older sound
// ending or failing must never clear a newer clip or its pending generation.
function watchCompletion(clip, sound) {
  const finish = () => {
    if (playing !== clip) return;
    clearCompletionWatch(clip);
    playing = null;
    if (clip.registryId) finishAudio(clip.registryId, "ended", "native playback completed");
    notifyState();
  };
  const fail = () => {
    if (playing !== clip) return;
    ui.notifications?.warn?.("Narration audio failed to start or play on this client. Try again.");
    clip.failure = "native playback failed";
    if (clip.registryId) updateAudio(clip.registryId, { status: "failed", detail: clip.failure });
    broadcastStop(clip.src);
  };
  for (const event of ["end", "stop", "error"]) {
    try { sound.addEventListener?.(event, event === "error" ? fail : event === "stop" ? () => {
      if (playing !== clip) return;
      clearCompletionWatch(clip);
      playing = null;
      if (clip.registryId) finishAudio(clip.registryId, "stopped", "native playback stopped");
      notifyState();
    } : finish, { once: true }); }
    catch { /* Use documented Sound.playing/failed accessors instead. */ }
  }
  if (sound.failed === true) { fail(); return false; }
  if (typeof sound.playing === "boolean" || "failed" in sound) {
    let seenPlaying = sound.playing === true;
    const startedAt = Date.now();
    clip.watch = setInterval(() => {
      if (playing !== clip) { clearCompletionWatch(clip); return; }
      if (sound.playing === true) seenPlaying = true;
      if (sound.failed === true ||
          (!seenPlaying && sound.playing === false && Date.now() - startedAt >= 30000)) fail();
      else if (seenPlaying && sound.playing === false) finish();
    }, 500);
  }
  return true;
}

export function stopNarration() {
  if (!game.user?.isGM && !clientMayRequestNarration() && !pending && !playing) return;
  audioTrace("stop narration requested", { pendingKey: pending?.key ?? null, playingSrc: playing?.src ?? null });
  const request = pending;
  pending = null;
  request?.controller.abort();
  // Foundry can keep an AMBA sound in game.audio.playing after the Bridge's
  // local clip reference was cleared. Scan and stop every active AMBA URL so
  // the GM's emergency Stop action still works for an untracked clip.
  silenceAmbaNarration();
  notifyState();
}

function narrationStopAccepted(payload, userId) {
  if (payload?.type !== "narration-stop" || !isAmbaNarrationUrl(payload.src)) return false;
  const sender = typeof userId === "string" ? game.users?.get?.(userId) : null;
  if (!sender) return false;
  if (sender.isGM) return true;
  return !game.users?.activeGM && (playerNarrationHosts.has(userId) || clientDrivesJournalPins());
}

async function fetchVoices(base, signal) {
  const response = await fetch(`${base}/api/foundry/narrations/voices`, { redirect: "error", cache: "no-store", signal });
  if (!response.ok) throw new Error(`Could not fetch AMBA voices (${response.status}).`);
  const json = await response.json();
  if (!Array.isArray(json.voices) || json.voices.length !== 8) throw new Error("AMBA did not return its eight narration voices.");
  return json.voices;
}

export function preferredNarrationVoice(voices, saved, gender, accent) {
  const matching = voices.filter(v =>
    (!["male", "female"].includes(gender) || v.gender === gender) &&
    (!["us", "british", "australian"].includes(accent) ||
      (accent === "british" ? v.id.startsWith("en-GB-") :
        accent === "us" ? v.id.startsWith("en-US-") : v.id.includes("storyteller"))));
  if (matching.length === 0) return saved || DEFAULT_VOICE;
  return matching.find(v => v.id === saved)?.id ??
    matching.find(v => v.id === (gender === "male" ? "en-US-GuyNeural" : DEFAULT_VOICE))?.id ??
    matching[0]?.id;
}

async function chooseNarrationVoice(voices, gender) {
  if (["male", "female"].includes(gender)) voices = voices.filter(v => v.gender === gender);
  const Dialog = globalThis.foundry?.applications?.api?.DialogV2;
  if (!Dialog?.prompt) throw new Error("Foundry v14 DialogV2 is required for narration.");
  const selected = preferredNarrationVoice(voices, game.settings.get(MODULE_ID, "narrationVoiceId"), gender);
  const rate = game.settings.get(MODULE_ID, "narrationRate");
  const choices = ["male", "female"].flatMap((gender) =>
    voices.filter((v) => v.gender === gender).map((v) =>
      `<option value="${htmlEscape(v.id)}" ${v.id === selected ? "selected" : ""}>${htmlEscape(v.label)} (${gender})</option>`)
  ).join("");
  const speeds = RATES.map((value) =>
    `<option value="${value}" ${value === rate ? "selected" : ""}>${value}×</option>`).join("");
  return Dialog.prompt({
    window: { title: "Read Aloud to All Players" },
    content: `<div class="form-group"><label>AMBA narration voice</label><select name="voiceId">${choices}</select></div>
      <div class="form-group"><label>Playback speed</label><select name="rate">${speeds}</select></div>
      <p>The GM chooses one voice; all players hear the same recording through Foundry.</p>`,
    ok: {
      label: "Read Aloud",
      callback: (_event, button) => ({
        voiceId: button.form.elements.namedItem("voiceId")?.value,
        rate: Number(button.form.elements.namedItem("rate")?.value),
      }),
    },
    rejectClose: false,
  });
}

/** Shared GM-only entry point. The journal caller supplies a live passage guard;
 * chat retains its existing public-message eligibility and voice dialog. */
export async function startNarration(text, { chooseVoice = false, voiceGender, voiceAccent, art, key = null, validate = () => true, playersOnly = false, voiceId: requestedVoiceId, rate: requestedRate, notify = true } = {}) {
  audioTrace("start requested", { key, textLength: typeof text === "string" ? text.trim().length : 0, chooseVoice, playersOnly, requestedVoiceId: requestedVoiceId ?? null, requestedRate: requestedRate ?? null, hasPending: Boolean(pending), hasPlaying: Boolean(playing) });
  if (!clientMayRequestNarration() || pending || typeof text !== "string" || !text.trim()) {
    audioTrace("start rejected", { reason: !clientMayRequestNarration() ? "not-narration-driver" : pending ? "already-pending" : "empty-text" });
    return false;
  }
  text = text.trim();
  if (text.length > 12000) {
    ui.notifications?.warn?.("AMBA narration is limited to 12,000 characters.");
    return false;
  }
  const request = { key, controller: new AbortController() };
  const current = () => pending === request && clientMayRequestNarration();
  const eligible = () => current() && validate();
  pending = request;
  notifyState();
  let clip = null;
  try {
    if (!eligible()) return false;
    const pairing = pairedServer();
    audioTrace("pairing accepted", { base: pairing.base, jobId: pairing.jobId });
    const voices = await fetchVoices(pairing.base, request.controller.signal);
    audioTrace("voices fetched", { count: voices.length }, "extensive");
    if (!eligible()) return false;
    const explicitVoice = typeof requestedVoiceId === "string" && voices.some(v => v.id === requestedVoiceId)
      ? requestedVoiceId : "";
    const explicitRate = RATES.includes(requestedRate) ? requestedRate : null;
    const choice = chooseVoice ? await chooseNarrationVoice(voices, voiceGender) : {
      voiceId: explicitVoice || preferredNarrationVoice(voices, game.settings.get(MODULE_ID, "narrationVoiceId"), voiceGender, voiceAccent),
      rate: explicitRate ?? game.settings.get(MODULE_ID, "narrationRate") ?? 1,
    };
    if (!choice || !eligible()) return false;
    if (!voices.some(v => v.id === choice.voiceId &&
      (!voiceGender || v.gender === voiceGender) &&
      (!voiceAccent || preferredNarrationVoice([v], choice.voiceId, voiceGender, voiceAccent) === choice.voiceId))) throw new Error("Unknown AMBA voice. Right-click to select a voice.");
    if (!RATES.includes(choice.rate)) throw new Error("Invalid AMBA narration speed. Right-click to select a speed.");
    if (chooseVoice || (voiceGender && !explicitVoice)) {
      await game.settings.set(MODULE_ID, "narrationVoiceId", choice.voiceId);
      if (!eligible()) return false;
      if (chooseVoice) await game.settings.set(MODULE_ID, "narrationRate", choice.rate);
    }
    if (!eligible()) return false;

    // Open the shared art before requesting cloud synthesis; players can view it while audio is generated.
    try {
      const target = typeof art === "function" ? art() : art;
      if (eligible()) shareReadAloudArt(target, game, { allowPlayerHost: !game.user?.isGM });
    } catch (err) { console.warn("amba-bridge | narration artwork", err); }

    ui.notifications?.info?.("AMBA is generating narration for the players.");
    const response = await fetch(`${pairing.base}/api/foundry/narrations`, {
      method: "POST", redirect: "error", cache: "no-store", signal: request.controller.signal,
      headers: { "content-type": "application/json", "x-amba-foundry-job-token": pairing.token },
      body: JSON.stringify({ jobId: pairing.jobId, text, voiceId: choice.voiceId, rate: choice.rate }),
    });
    audioTrace("narration response received", { status: response.status, ok: response.ok });
    if (!response.ok) {
      let detail = `Narration request failed (${response.status})`;
      try { const result = await response.json(); if (result.error) detail = result.error; } catch { /* no JSON */ }
      throw new Error(detail);
    }
    const result = await response.json();
    if (!eligible()) return false;
    const url = new URL(String(result.path ?? ""), pairing.base);
    audioTrace("narration URL received", { path: url.pathname, origin: url.origin }, "extensive");
    if (url.origin !== pairing.base || url.search || url.hash || url.username || url.password || !/^\/api\/foundry\/narrations\/[0-9a-f]{48}\.mp3$/.test(url.pathname))
      throw new Error("AMBA returned an invalid narration audio URL.");
    if (["localhost", "127.0.0.1"].includes(new URL(pairing.base).hostname))
      ui.notifications?.warn?.("Other players cannot download narration from your localhost; use hosted AMBA for remote players.");

    const AudioHelper = globalThis.foundry?.audio?.AudioHelper ?? globalThis.AudioHelper;
    if (typeof AudioHelper?.play !== "function") throw new Error("Foundry audio API is unavailable.");
    // Only replace existing audio after the new clip is ready. Do not cancel this request.
    broadcastStop(playing?.src);
    clip = { src: url.href, sound: null, key, stoppedSounds: new Set(), watch: null,
      registryId: registerAudio({ kind: "narration", src: url.href, status: "loading", key }) };
    playing = clip;
    const volume = Math.max(0, Math.min(1, Number(game.settings.get(MODULE_ID, "narrationVolume") ?? 0.85)));
    audioTrace("AudioHelper.play starting", { src: clip.src, channel: "interface", volume, broadcast: true });
    const sound = await Promise.resolve(AudioHelper.play(
      { src: clip.src, channel: "interface", volume, loop: false, autoplay: true }, true,
    ));
    audioTrace("AudioHelper.play returned", { src: clip.src, hasSound: Boolean(sound), soundPlaying: sound?.playing ?? null, soundFailed: sound?.failed ?? null, soundVolume: sound?.volume ?? null }, "extensive");
    if (!eligible() || playing !== clip) {
      if (sound && sound !== playing?.sound && !clip.stoppedSounds.has(sound)) {
        clip.stoppedSounds.add(sound);
        stopSound(sound);
      }
      // A load may have completed after Stop was sent; repeat for remote clients.
      // Never stop a newer clip which happens to use the same URL.
      if (playing === clip || playing?.src !== clip.src) broadcastStop(clip.src, clip.stoppedSounds);
      return false;
    }
    if (!sound) throw new Error("Foundry did not start narration playback.");
    clip.sound = sound;
    if (clip.registryId) updateAudio(clip.registryId, {
      status: "playing",
      detail: playersOnly ? "local copy muted; remote broadcast active" : "native playback started",
      soundId: sound.id ?? null,
    });
    if (playersOnly) {
      // Leave the broadcast volume alone. Zeroing this sound after AudioHelper.play
      // is what remote clients receive, so a pin trigger was silent at the table.
      audioTrace("player narration left at broadcast volume", { src: clip.src, volume: sound.volume });
      await waitForPlayersNarration(clip, sound);
    } else if (!watchCompletion(clip, sound)) return false;
    else audioTrace("local narration watch installed", { src: clip.src, soundPlaying: sound.playing ?? null, soundFailed: sound.failed ?? null }, "extensive");
    ui.notifications?.info?.("Narration broadcast sent. Players may need to unlock browser audio.");
    return true;
  } catch (err) {
    audioTrace("narration failed", { key, error: err instanceof Error ? err.message : String(err), src: clip?.src ?? null });
    if (playing === clip && clip) {
      clip.failure = err instanceof Error ? err.message : String(err);
      broadcastStop(clip.src);
    }
    if (current()) {
      console.error("amba-bridge | narration failed", err);
      if (notify) ui.notifications?.error?.(err instanceof Error ? err.message : "Could not narrate this passage.");
    }
    return false;
  } finally {
    if (pending === request) {
      pending = null;
      notifyState();
    }
  }
}

async function readAloudToPlayers(message) {
  const text = readAloudMessageText(message);
  return startNarration(text, {
    chooseVoice: true, key: message?.id ? "chat:" + message.id : null,
    validate: () => readAloudMessageText(message) === text,
    art: () => readAloudMessageArt(message),
  });
}

/** Call in init, before Foundry constructs the ChatLog context menu. */
export function registerNarrationSettingsAndMenu() {
  game.settings.register(MODULE_ID, "narrationDefaultGender", {
    scope: "world", config: false, type: String, default: "",
  });
  game.settings.register(MODULE_ID, "narrationDefaultAccent", {
    scope: "world", config: false, type: String, default: "",
  });
  game.settings.register(MODULE_ID, "narrationVoiceId", {
    scope: "client", config: false, type: String, default: DEFAULT_VOICE,
  });
  game.settings.register(MODULE_ID, "narrationRate", {
    scope: "client", config: false, type: Number, default: 1,
  });
  game.settings.register(MODULE_ID, "narrationVolume", {
    scope: "client", config: false, type: Number, default: 0.85,
  });
  Hooks.on("getChatMessageContextOptions", (_app, entries) => {
    if (!Array.isArray(entries)) return;
    entries.push({
      label: "Read Aloud (AMBA)",
      icon: "fa-solid fa-volume-high",
      visible: (element) => game.user?.isGM && Boolean(readAloudMessageText(chatMessage(element))),
      // Foundry V14 uses label/visible/onClick (event, HTMLElement).
      onClick: (_event, element) => void readAloudToPlayers(chatMessage(element)),
    });
    entries.push({
      label: "Stop AMBA Narration",
      icon: "fa-solid fa-stop",
      visible: () => game.user?.isGM && Boolean(playing?.src || pending),
      onClick: () => stopNarration(),
    });
  });
}

export function receiveNarrationArt(payload, userId, gameLike = globalThis.game, openArt = openReadAloudArt) {
  const sender = typeof userId === "string" ? gameLike?.users?.get?.(userId) : null;
  const senderTrusted = Boolean(sender?.isGM) || (!sender?.isGM && sender && !gameLike?.users?.activeGM);
  if (payload?.type !== "narration-art" || !gameLike?.user || gameLike.user.isGM || !senderTrusted) return false;
  const src = narrationArtSource(payload.src);
  if (!src) return false;
  void Promise.resolve().then(() => {
    if (!gameLike.user?.isGM) return openArt({ src, title: String(payload.title || "Background art") });
  }).catch(err => console.warn("amba-bridge | narration artwork", err));
  return true;
}

export function registerNarrationSocket() {
  // Foundry appends the emitting user id. A player-forged payload cannot set that argument.
  game.socket?.on?.(`module.${MODULE_ID}`, (payload, userId) => {
    if (payload?.type === "player-narration-host") {
      const sender = game.users?.get?.(userId);
      if (!sender?.isGM) notePlayerNarrationHost(userId, payload.paired === true && !game.users?.activeGM);
      return;
    }
    if (payload?.type === "narration-art") {
      receiveNarrationArt(payload, userId);
      return;
    }
    if (payload?.type === "show-actor") {
      // Players open the shared Actor locally. The GM stays on the encounter journal.
      if (game.user?.isGM) return;
      const sender = game.users?.get?.(userId);
      if (!sender?.isGM) return;
      const actor = game.actors?.get?.(payload.actorId);
      if (typeof actor?.testUserPermission === "function" && !actor.testUserPermission(game.user, "LIMITED")) return;
      if (typeof actor?.sheet?.render === "function") actor.sheet.render(true);
      return;
    }
    if (!narrationStopAccepted(payload, userId)) return;
    stopLocalNarration(payload.src);
  });
}

