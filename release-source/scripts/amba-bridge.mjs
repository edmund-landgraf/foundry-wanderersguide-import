import {
  applyPackLookupToManifest,
  indexPf2eNpcPacks,
  pickupPublishJob,
  preparePublishJob,
  shouldSkipWguiActor,
} from "./ambaPublisher/index.mjs";
import { folderForPath, lootPublishWarningSummary, parseJobHandle, postPublishSummary, publishJob, summarizePublishResults, updateImportPrompt } from "./ambaPublisher/publish.mjs";
import { createPublishProgress } from "./ambaPublisher/progress.mjs";
import { activeLocalCaptures, archiveLocalTranscript, captureChat, restoreLocalCaptures, startLocalCapture, saveCombatLogToWgui, archiveUploadPayload } from "./wguiClient/index.mjs";
import { focusCombatForJournal, journalCombatControl, noteContextEntries, onActivateNote, startEncounter } from "./encounter.mjs";
import { installGmSyndicationLinks } from "./ambaPublisher/gmSyndicationLinks.mjs";
import { installRollTablePresentation, restrictRollGuidanceControls, protectRollGuidanceSheet, guardRollGuidanceOwnership } from "./ambaPublisher/rollTablePresentation.mjs";
import { restrictNpcCompanionControls, protectNpcCompanionSheet, guardNpcCompanionOwnership } from "./ambaPublisher/npcPrivacy.mjs";
import { installChatImageClicks, installNarrativeArtPopoutFit } from "./ambaPublisher/chatPush.mjs";
import { announcePlayerNarrationHost, readAloudPickup, registerNarrationSettingsAndMenu, registerNarrationSocket, restoreReadAloudPickup, saveReadAloudPickup, stopNarration } from "./ambaPublisher/narration.mjs";
import { registerJournalPinHooks } from "./ambaPublisher/journalPinTrigger.mjs";
import { registerJournalNarrationHooks } from "./ambaPublisher/journalNarration.mjs";
import { registerLetterSheetHooks } from "./ambaPublisher/letterSheet.mjs";
import { DEFAULT_RELAY_URL, runFoundryReadRelay, validateReadConfig } from "./foundry-read-relay.mjs";
import { applyPlaylistPush } from "./ambaPublisher/playlistPush.mjs";
import { registerJournalPlaylistHooks } from "./journalPlaylist.mjs";
import { acknowledgePendingEvent, processPendingEvents, pullPendingEvents } from "./ambaPublisher/pendingEvents.mjs";
import { clearAudioRegistry, getAudioDiagnostics } from "./audioRegistry.mjs";

const AMBA_BASE_URLS = {
  "http://localhost:3101": "Local - http://localhost:3101",
  "https://amba.unwhelm.online": "Hosted - https://amba.unwhelm.online",
};

const PF2_SEARCH_BASE_URLS = {
  "http://localhost:3333": "Local - http://localhost:3333",
  "https://pf2.unwhelm.online": "Hosted - https://pf2.unwhelm.online",
};

// Settings must be registered in init so they appear in Configure Settings before ready.
Hooks.once("init", () => {
  console.log("amba-bridge | init");
  registerNarrationSettingsAndMenu();
  registerConnectMenu();
  game.settings?.register?.("amba-bridge", "audioLogLevel", {
    name: "Audio logging",
    hint: "Off: no diagnostic audio logs. Regular: lifecycle and failure logs. Extensive: per-client delivery and playback details.",
    scope: "client",
    config: true,
    type: String,
    choices: { off: "Off", regular: "Regular", extensive: "Extensive" },
    default: "regular",
  });
  game.settings?.register?.("amba-bridge", "ambaBaseUrl", {
    name: "AMBA base URL",
    hint: "Where publish jobs are picked up. Local AMBA is http://localhost:3101. Hosted AMBA is https://amba.unwhelm.online.",
    scope: "world",
    config: true,
    type: String,
    choices: AMBA_BASE_URLS,
    default: "https://amba.unwhelm.online",
  });
  game.settings?.register?.("amba-bridge", "pf2SearchBaseUrl", {
    name: "PF2 Search base URL",
    hint: "Compared with PF2 Import's source. Creature sheets and art come from PF2 Import, which has the art password.",
    scope: "world",
    config: true,
    type: String,
    choices: PF2_SEARCH_BASE_URLS,
    default: "http://localhost:3333",
  });
  game.settings?.register?.("amba-bridge", "makeTokenArt", {
    name: "Use creature art for tokens",
    hint: "Off: each copy gets a numbered letter token. On: use the creature's prototype art.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });
  game.settings?.register?.("amba-bridge", "openSyndicationInFoundry", {
    name: "Open syndication links in Foundry",
    hint: "On: a syndicated page opens in a Foundry window. Off: open that page in your web browser.",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
  });
  game.settings?.register?.("amba-bridge", "overwriteFoundry", {
    name: "Overwrite Foundry",
    hint: "On: republish writes AMBA scene settings, including grid size, over the Foundry scene. Off: leave a scene setting that already differs from AMBA.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });
  game.settings?.register?.("amba-bridge", "importPcTokens", {
    name: "Import PC tokens (without WGUI)",
    hint: "Off by default. On: each active AMBA PC placeholder becomes one actorless token along the top of the scene. Skipped when the job already includes WGUI player characters.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });
  game.settings?.register?.("amba-bridge", "compendiumPacks", {
    scope: "world", config: false, type: Object, default: {},
  });
  game.settings?.register?.("amba-bridge", "lastPublishResults", {
    scope: "world",
    config: false,
    type: Object,
    default: {},
  });
  game.settings?.register?.("amba-bridge", "lastSuccessfulPublish", {
    scope: "world",
    config: false,
    type: Object,
    default: {},
  });
  // Client storage keeps the pickup credential out of player-readable world settings.
  game.settings?.register?.("amba-bridge", "readAloudPickup", {
    scope: "client", config: false, type: Object, default: {},
  });
  game.settings?.register?.("amba-bridge", "captureLocalCombatLogs", {
    name: "Record public combat rolls locally", hint: "Opt-in GM browser storage. No private rolls. Upload only after explicit GM review.",
    scope: "client", config: true, type: Boolean, default: false,
  });
  game.settings?.register?.("amba-bridge", "localCombatLogs", {
    scope: "client", config: false, type: Object, default: {},
  });
  // Client scope, same privacy rule as a Wanderer's Guide API key: not logged, not a world setting.
  game.settings?.register?.("amba-bridge", "readRelayCode", {
    name: "Foundry to WGUI connection code",
    hint: "GM only. 16 to 128 character shared secret for Import from Foundry. Blank disables the relay. Stored in this browser only.",
    scope: "client", config: game.user?.isGM === true, type: String, default: "", onChange: () => { if (game.ready) startFoundryReadRelay(); },
  });
  game.settings?.register?.("amba-bridge", "readRelayUrl", {
    name: "Foundry to WGUI relay URL",
    hint: "Local relay defaults to http://127.0.0.1:8787. Use an HTTPS origin for a remote relay.",
    scope: "client", config: game.user?.isGM === true, type: String, default: DEFAULT_RELAY_URL, onChange: () => { if (game.ready) startFoundryReadRelay(); },
  });
});

let foundryReadController = null;

function startFoundryReadRelay() {
  foundryReadController?.abort();
  foundryReadController = null;
  if (!game.user?.isGM || !game.world?.id) return;
  // The import module owns this dial when both are enabled, so a world does not open two sessions.
  if (game.modules?.get?.("foundry-wanderersguide-import")?.active) return;
  const code = game.settings.get("amba-bridge", "readRelayCode");
  if (!String(code ?? "").trim()) return;
  const config = {
    code,
    relayUrl: game.settings.get("amba-bridge", "readRelayUrl"),
    worldId: game.world.id,
    origin: globalThis.location?.origin ?? "",
  };
  try {
    validateReadConfig(config);
  } catch (error) {
    ui.notifications?.warn?.("AMBA Bridge read relay: " + error.message);
    return;
  }
  const controller = new AbortController();
  foundryReadController = controller;
  void runFoundryReadRelay({
    gameRef: game,
    config,
    signal: controller.signal,
    onState: (state) => {
      if (state === "connected") console.info("amba-bridge | read relay connected");
    },
  }).catch(() => {
    if (!controller.signal.aborted) ui.notifications?.warn?.("AMBA Bridge read relay stopped. Check relay settings.");
  });
}

function notifyEncounterResult(result) {
  if (result?.alreadyStarted) {
    ui.notifications?.info?.("Encounter already underway; existing combat left unchanged.");
    return;
  }
  if (result?.ok) {
    ui.notifications?.info?.(`Encounter started: ${result.added} combatant(s) added, ${result.revealed} token(s) revealed.`);
  } else {
    ui.notifications?.warn?.(`Could not start encounter: ${result?.reason ?? "unknown error"}`);
  }
}

async function startEncounterFromApi(encounterId) {
  try {
    const result = await startEncounter(encounterId);
    notifyEncounterResult(result);
    return result;
  } catch (err) {
    console.error("amba-bridge | start encounter failed", err);
    const result = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    notifyEncounterResult(result);
    return result;
  }
}

function journalEntryFromPointer(target) {
  const root = target?.closest?.(".application");
  if (!root?.id) return null;
  const app = globalThis.foundry?.applications?.instances?.get?.(root.id);
  const entry = app?.document ?? app?.object;
  return entry?.documentName === "JournalEntry" ? entry : null;
}

Hooks.once("ready", async () => {
  clearAudioRegistry();
  try {
    await restoreReadAloudPickup();
  } catch (err) {
    console.warn("amba-bridge | could not restore narration pairing", err);
  }
  registerJournalPinHooks();
  registerJournalPlaylistHooks();
  registerJournalNarrationHooks();
  registerLetterSheetHooks();
  console.log("amba-bridge | ready (Foundry V14 / pf2e)");
  registerNarrationSocket();
  announcePlayerNarrationHost();
  const mod = game.modules?.get?.("amba-bridge");
  if (mod) mod.api = { ...(mod.api ?? {}), ...globalThis.ambaBridge };
  installChatImageClicks();
  installNarrativeArtPopoutFit();
  startFoundryReadRelay();
  if (game.user?.isGM) restoreCombatLogs();
  window.setInterval(() => void pullPendingDeliveries(), 3000);
  Hooks.on("updateUser", () => { if (game.ready) announcePlayerNarrationHost(); });
  document.addEventListener(
    "pointerdown",
    (event) => {
      const entry = journalEntryFromPointer(event.target);
      if (entry) focusCombatForJournal(entry);
    },
    true,
  );
});

// Double-click opens the journal and focuses this pin's combat. Right-click can start it.
// The open journal also has a Show Combat header button, and focusing it moves the pager.
Hooks.on("renderSettingsConfig", (_app, html) => {
  const root = html?.[0] ?? html;
  const input = root?.querySelector?.('input[name="amba-bridge.readRelayCode"]');
  if (!input) return;
  input.type = "password";
  input.autocomplete = "off";
});
Hooks.on("activateNote", (note) => onActivateNote(note));
Hooks.on("renderRollTableSheet", (app, html) => installRollTablePresentation(app, html));
for (const sheet of ["JournalEntrySheet", "JournalSheet", "JournalEntryPageSheet", "JournalEntryPageHTMLSheet", "JournalTextPageSheet", "JournalPageSheet"]) {
  Hooks.on("getHeaderControls" + sheet, (app, controls) => {
    restrictRollGuidanceControls(app, controls);
    restrictNpcCompanionControls(app, controls);
  });
  Hooks.on("render" + sheet, (app, html) => {
    protectRollGuidanceSheet(app, html);
    protectNpcCompanionSheet(app, html);
  });
}
Hooks.on("preUpdateJournalEntry", (doc, changes) => {
  if (guardRollGuidanceOwnership(doc, changes) === false) return false;
  return guardNpcCompanionOwnership(doc, changes);
});
Hooks.on("preUpdateJournalEntryPage", (doc, changes) => {
  if (guardRollGuidanceOwnership(doc, changes) === false) return false;
  return guardNpcCompanionOwnership(doc, changes);
});
for (const hook of ["renderJournalEntrySheet", "renderJournalSheet"]) {
  Hooks.on(hook, (app) => {
    const entry = app?.document ?? app?.object;
    if (entry) focusCombatForJournal(entry);
  });
}
// Full designer links are resolved only inside GM journal render hooks.
for (const hook of ["renderJournalEntrySheet", "renderJournalSheet", "renderJournalEntryPageSheet", "renderJournalTextPageSheet", "renderJournalPageSheet"]) {
  Hooks.on(hook, (app, html) => installGmSyndicationLinks(app, html));
}
Hooks.on("getHeaderControlsJournalEntrySheet", (app, controls) => {
  if (!Array.isArray(controls)) return;
  const entry = app?.document ?? app?.object;
  const control = journalCombatControl(entry);
  if (control) controls.push(control);
});
for (const hook of ["getNoteContextOptions", "getNotePlaceableContextOptions"]) {
  Hooks.on(hook, (_app, entries) => {
    if (Array.isArray(entries)) entries.push(...noteContextEntries());
  });
}

let deliveryPolling = false;
let pairingRejectedLogged = false;
let pairingBackoffUntil = 0;
/** Expired or rejected pairings stop polling. Play stays in Foundry until the GM reconnects. */
let bridgePaused = false;
async function pullPendingDeliveries() {
  if (!game.user?.isGM || bridgePaused) return;
  if (deliveryPolling) return;
  if (Date.now() < pairingBackoffUntil) return;
  const scene = game.scenes?.active;
  const baseUrl = game.settings?.get?.("amba-bridge", "ambaBaseUrl");
  const pickup = readAloudPickup();
  if (!baseUrl || !pickup?.jobId || !pickup?.token || !sameOrigin(baseUrl, pickup.baseUrl)) return;
  const world = globalThis.location?.origin;
  deliveryPolling = true;
  try {
    let events;
    try {
      events = await pullPendingEvents(baseUrl, pickup, globalThis.fetch, world);
    } catch (err) {
      if (err?.status === 401) {
        // The adventure is already in the world. Stop asking AMBA until the GM reconnects.
        bridgePaused = true;
        if (!pairingRejectedLogged) {
          pairingRejectedLogged = true;
          console.info("amba-bridge | bridge token expired; play continues without AMBA until Reconnect to AMBA");
        }
        return;
      }
      pairingRejectedLogged = false;
      pairingBackoffUntil = Date.now() + 5 * 60_000;
      console.info("amba-bridge | AMBA is not reachable; play continues locally");
      return;
    }
    pairingRejectedLogged = false;
    await processPendingEvents(events, {
      scene,
      game,
      playlistContext: {
        playlists: game.playlists,
        Playlist: globalThis.Playlist,
        Folder: globalThis.Folder,
        game,
        folderForPath: (folderType, path) => folderForPath({ Folder: globalThis.Folder, game }, folderType, { source: {} }, path),
      },
      acknowledge: (event, result) => acknowledgePendingEvent(baseUrl, pickup, event, globalThis.fetch, world, result),
      onError: (event, err) => {
        console.error("amba-bridge | pending delivery failed", event?.type, err);
        ui.notifications?.error?.(`Could not apply ${event?.type ?? "Foundry delivery"}: ${err instanceof Error ? err.message : err}`);
      },
    });
  } finally {
    deliveryPolling = false;
  }
}

function sameOrigin(left, right) {
  return String(left ?? "").replace(/\/+$/, "") === String(right ?? "").replace(/\/+$/, "");
}

let combatArchives = [];
let combatLogsWrite = Promise.resolve();
const combatRounds = new Map();

function localLogKey() {
  return JSON.stringify([game.world?.id ?? "", game.user?.id ?? ""]);
}

function recordingEnabled() {
  return game.user?.isGM === true && game.settings?.get?.("amba-bridge", "captureLocalCombatLogs") === true;
}

function restoreCombatLogs() {
  const saved = game.settings?.get?.("amba-bridge", "localCombatLogs")?.[localLogKey()] ?? {};
  restoreLocalCaptures(saved.active);
  combatArchives = Array.isArray(saved.archives) ? saved.archives.slice(-12) : [];
  for (const combat of game.combats?.contents ?? []) {
    if (combat.round > 0) combatRounds.set(combat.id, combat.round);
  }
}

function persistLocalCombatLogs() {
  if (!game.user?.isGM || typeof game.settings?.set !== "function") return combatLogsWrite;
  const key = localLogKey();
  const snapshot = { active: activeLocalCaptures(), archives: combatArchives.slice(-12) };
  combatLogsWrite = combatLogsWrite.then(async () => {
    const current = game.settings.get("amba-bridge", "localCombatLogs") ?? {};
    await game.settings.set("amba-bridge", "localCombatLogs", { ...current, [key]: snapshot });
    return true;
  }).catch(() => { ui.notifications?.warn?.("AMBA could not persist the local combat archive."); return false; });
  return combatLogsWrite;
}

function beginCombatCapture(combat) {
  if (!recordingEnabled() || !combat?.id || !(combat.round > 0)) return;
  combatRounds.set(combat.id, combat.round);
  if (startLocalCapture({ id: combat.id, sceneId: combat.scene?.id ?? combat.scene })) void persistLocalCombatLogs();
}

function finishCombatCapture(combat) {
  if (!game.user?.isGM || !combat?.id) return;
  const flags = combat.flags?.["amba-bridge"] ?? {};
  const lastRound = Math.max(Number(combat.round) || 0, combatRounds.get(combat.id) ?? 1);
  combatRounds.delete(combat.id);
  const log = archiveLocalTranscript({
    id: combat.id, worldId: game.world?.id, round: lastRound,
    combatants: Array.from(combat.combatants?.contents ?? combat.combatants ?? [], (row) => ({
      foundryCombatantId: row.id, name: row.name, initiative: row.initiative,
    })),
    wguiEncounterId: flags.wguiEncounterId,
    wguiCampaignId: flags.wguiCampaignId ?? flags.campaignId,
  });
  if (log && !combatArchives.some((row) => row.exportId === log.exportId)) {
    combatArchives = [...combatArchives, log].slice(-12);
    ui.notifications?.info?.("AMBA combat log archived locally for GM review.");
  }
  void persistLocalCombatLogs();
}

Hooks.on("createCombat", beginCombatCapture);
Hooks.on("updateCombat", (combat, changes) => {
  if (!game.user?.isGM) return;
  if (Object.hasOwn(changes ?? {}, "round") && !(combat.round > 0)) finishCombatCapture(combat);
  else beginCombatCapture(combat);
});
Hooks.on("combatEnd", finishCombatCapture);
Hooks.on("deleteCombat", finishCombatCapture);
Hooks.on("createChatMessage", (message) => {
  if (!recordingEnabled()) return;
  const combat = game.combats?.active ?? game.combat;
  if (!combat?.id || !(combat.round > 0)) return;
  beginCombatCapture(combat);
  const participants = Array.from(combat.combatants?.contents ?? combat.combatants ?? [], (row) => ({
    actorId: row.actorId ?? row.actor?.id, tokenId: row.tokenId ?? row.token?.id,
  }));
  if (captureChat(combat.id, message, participants, combat.round)) void persistLocalCombatLogs();
});

const archiveUploads = new Set();
const escapeArchiveHtml = value => String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");

async function openCombatArchive() {
  if (!game.user?.isGM) return;
  const DialogV2 = foundry?.applications?.api?.DialogV2;
  if (!DialogV2?.prompt) return ui.notifications?.warn?.("Combat archive review requires Foundry DialogV2.");
  if (!combatArchives.length) return ui.notifications?.info?.("No local combat archives yet. Enable recording in AMBA Bridge settings.");
  const snapshot = [...combatArchives];
  const choices = snapshot.map((row, i) => `<option value="${i}">${escapeArchiveHtml(row.endedAt)} - ${row.transcript?.length ?? 0} rolls${row.uploadReceipt ? " (uploaded)" : row.uploadTarget ? " (retry pending)" : ""}</option>`).join("");
  let index;
  try {
    index = await DialogV2.prompt({ window: { title: "Review local combat archives" },
      content: `<label>Archive<select name="archive">${choices}</select></label>`,
      ok: { label: "Review", callback: (_e, button) => Number(button.form.elements.archive.value) }, rejectClose: false });
  } catch { return; }
  if (index == null || !Number.isInteger(index) || !game.user?.isGM) return;
  const selected = snapshot[index];
  const log = combatArchives.find(row => row.worldId === selected?.worldId && row.exportId === selected?.exportId);
  if (!log || archiveUploads.has(log.exportId)) return;
  if (log.uploadReceipt) return ui.notifications?.info?.(`Archive already uploaded. Receipt: ${log.uploadReceipt.receipt}`);
  // The chosen destination is locked after the first upload attempt, including a lost response.
  const prior = log.uploadTarget;
  const campaign = prior?.campaignId ?? log.wguiCampaignId ?? "";
  const encounter = prior?.encounterId ?? log.wguiEncounterId ?? "";
  const preview = escapeArchiveHtml(JSON.stringify(log.transcript, null, 2));
  const locked = prior ? " readonly" : "";
  let input;
  try {
    input = await DialogV2.prompt({ window: { title: "Confirm WGUI combat archive upload" },
      content: `<p>Review public roll data below. Upload appends to one WGUI encounter; it does not change its combatants.</p>
      <pre style="max-height:240px;overflow:auto;white-space:pre-wrap">${preview}</pre>
      <label>Campaign ID<input name="campaign" type="number" min="1" value="${escapeArchiveHtml(campaign)}"${locked} required></label>
      <label>Encounter ID<input name="encounter" type="number" min="1" value="${escapeArchiveHtml(encounter)}"${locked} required></label>
      <label>WGUI GM API key or session token<input name="key" type="password" autocomplete="off" required></label>`,
      ok: { label: "Confirm and append", callback: (_e, button) => ({
        campaignId: Number(button.form.elements.campaign.value),
        encounterId: Number(button.form.elements.encounter.value),
        apiKey: button.form.elements.key.value,
      }) }, rejectClose: false });
  } catch { return; }
  if (!input?.apiKey || !game.user?.isGM || archiveUploads.has(log.exportId) || log.uploadReceipt || !combatArchives.includes(log)) return;
  archiveUploads.add(log.exportId);
  try {
    const currentTarget = log.uploadTarget;
    if (currentTarget && (currentTarget.campaignId !== input.campaignId || currentTarget.encounterId !== input.encounterId)) throw new Error("Retry must use the original campaign and encounter.");
    archiveUploadPayload(log, input);
    log.uploadTarget = { campaignId: input.campaignId, encounterId: input.encounterId };
    if (!(await persistLocalCombatLogs())) throw new Error("Could not save the retry destination. Upload cancelled.");
    const receipt = await saveCombatLogToWgui({ log, mapping: log.uploadTarget, apiKey: input.apiKey });
    log.uploadReceipt = receipt;
    await persistLocalCombatLogs();
    ui.notifications?.info?.("Combat archive saved to WGUI.");
  } catch (err) {
    ui.notifications?.warn?.(err instanceof Error ? err.message : "WGUI archive upload failed; local archive retained.");
  } finally {
    input.apiKey = "";
    archiveUploads.delete(log.exportId);
  }
}

function registerConnectMenu() {
  const FormApplication = globalThis.FormApplication;
  if (!FormApplication || typeof game.settings?.registerMenu !== "function") return;
  class ConnectToAmba extends FormApplication {
    static get defaultOptions() {
      return foundry.utils.mergeObject(super.defaultOptions, {
        id: "amba-bridge-connect",
        title: "Connect to AMBA",
      });
    }
    async render() {
      reconnectToAmba();
      return this;
    }
    async _updateObject() {}
  }
  game.settings.registerMenu("amba-bridge", "connectToAmba", {
    name: "Connect to AMBA",
    label: "Connect",
    hint: "Link this browser to AMBA. When no Game Master is logged in, this client plays map-pin read-aloud and narration for the table.",
    icon: "fas fa-plug",
    type: ConnectToAmba,
    restricted: false,
  });
}

function ambaOrigin() {
  const base = String(game.settings?.get?.("amba-bridge", "ambaBaseUrl") ?? "").replace(/\/+$/, "");
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    return url.origin;
  } catch {
    return "";
  }
}

let reconnectListener = null;
function reconnectToAmba() {
  const base = ambaOrigin();
  if (!base) return ui.notifications?.warn?.("Set the AMBA base URL in Configure Settings > AMBA Bridge first.");
  const world = globalThis.location?.origin;
  if (!world) return;
  const popup = globalThis.open?.(
    `${base}/foundry-reconnect?origin=${encodeURIComponent(world)}`,
    "amba-foundry-reconnect",
    "width=480,height=640",
  );
  if (!popup) return ui.notifications?.warn?.("Allow the AMBA reconnect window, then try again.");
  if (reconnectListener) globalThis.removeEventListener("message", reconnectListener);
  const onMessage = (event) => {
    if (event.origin !== base) return;
    const data = event.data;
    if (!data || data.type !== "amba-foundry-reconnect" || !data.jobId || !data.token) return;
    globalThis.removeEventListener("message", onMessage);
    void saveReadAloudPickup(game, { baseUrl: base, jobId: String(data.jobId), token: String(data.token) }).then(() => {
      if (game.user?.isGM) {
        bridgePaused = false;
        pairingRejectedLogged = false;
        pairingBackoffUntil = 0;
        ui.notifications?.info?.("Connected to AMBA.");
        void pullPendingDeliveries();
        return;
      }
      announcePlayerNarrationHost();
      ui.notifications?.info?.(game.users?.activeGM
        ? "Connected to AMBA. The Game Master still plays map pins."
        : "Connected to AMBA. This client plays map pins until a Game Master logs in.");
    });
  };
  reconnectListener = onMessage;
  globalThis.addEventListener("message", onMessage);
}

async function promptAndPublish() {
  if (!game.user?.isGM) return ui.notifications?.warn?.("Only a GM can publish AMBA jobs.");
  if (!game.settings?.get?.("amba-bridge", "ambaBaseUrl")) {
    return ui.notifications?.warn?.("Set the AMBA base URL in Configure Settings > AMBA Bridge first.");
  }
  const DialogV2 = foundry?.applications?.api?.DialogV2;
  let handle;
  try {
    handle = DialogV2?.prompt
      ? await DialogV2.prompt({
          window: { title: "Publish from AMBA" },
          content: '<label>AMBA import key<input name="handle" type="password" autocomplete="off" /></label><label><input name="compendiums" type="checkbox" /> Export scenes and NPCs to world compendiums</label>',
          // V13+/V14 DialogV2 callback: (event, button, dialog); button.form is the dialog form.
          ok: { label: "Import", callback: (_event, button) => ({ handle: button.form.elements.handle.value, exportCompendiums: button.form.elements.compendiums.checked }) },
          rejectClose: false,
        })
      : globalThis.prompt?.("AMBA import key");
  } catch {
    return;
  }
  if (!handle) return;
  const progress = createPublishProgress();
  try {
    const trimmed = String(typeof handle === "string" ? handle : handle.handle).trim();
    const parsed = parseJobHandle(trimmed);
    const baseUrl = parsed.baseUrl ?? game.settings?.get?.("amba-bridge", "ambaBaseUrl");
    progress.step("Reading the AMBA job");
    const prepared = await preparePublishJob(baseUrl, parsed.jobId, parsed.token, game);
    const updatePrompt = updateImportPrompt(prepared);
    if (updatePrompt) {
      const DialogV2 = foundry?.applications?.api?.DialogV2;
      const confirmed = DialogV2?.prompt
        ? await DialogV2.prompt({
            window: { title: "Update this world" },
            content: updatePrompt.content,
            ok: { label: updatePrompt.label, callback: () => true },
            rejectClose: false,
          })
        : true;
      if (!confirmed) return;
    }
    const results = await publishJob(trimmed, undefined, {
      prepare: async () => prepared,
      exportCompendiums: typeof handle === "object" && handle.exportCompendiums === true,
      onProgress: (step) => progress.step(step),
    });
    await game.settings?.set?.("amba-bridge", "lastPublishResults", results);
    const { level, message } = summarizePublishResults(results);
    const keptMaps = results.skipped?.filter((row) => row?.reason === "unchanged-since-baseline").length ?? 0;
    progress.complete(level, level === "info" ? message.replace(/^AMBA publish:/, keptMaps ? "Update complete:" : "Publish complete:") : message);
    try {
      await postPublishSummary(results);
    } catch (err) {
      console.warn("amba-bridge | could not post publish summary", err);
    }
    if (results.errors.length) console.warn("amba-bridge | publish errors", results.errors);
    const lootWarning = lootPublishWarningSummary(results);
    if (lootWarning) {
      console.warn("amba-bridge | loot publish warnings", lootWarning, { errors: results.errors, skipped: results.skipped });
      ui.notifications?.warn?.(lootWarning, { permanent: true });
    }
  } catch (err) {
    console.error("amba-bridge | publish failed", err);
    progress.fail(`AMBA publish failed: ${err instanceof Error ? err.message : err}`);
  }
}

Hooks.on("renderSceneDirectory", (_app, html) => {
  if (!game.user?.isGM) return;
  const root = html instanceof HTMLElement ? html : html?.[0];
  // V13+/V14 directory header: <div class="header-actions action-buttons">.
  const header = root?.querySelector?.(".header-actions, .directory-header .action-buttons");
  if (!header || header.querySelector?.("[data-amba-publish]")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.ambaPublish = "1";
  button.innerHTML = '<i class="fa-solid fa-dragon"></i> Publish from AMBA';
  button.addEventListener("click", () => void promptAndPublish());
  header.append(button);
  const reconnect = document.createElement("button");
  reconnect.type = "button";
  reconnect.dataset.ambaReconnect = "1";
  reconnect.textContent = "Reconnect to AMBA";
  reconnect.addEventListener("click", () => reconnectToAmba());
  header.append(reconnect);
  const archives = document.createElement("button");
  archives.type = "button";
  archives.dataset.ambaArchives = "1";
  archives.textContent = "AMBA Combat Archives";
  archives.addEventListener("click", () => void openCombatArchive());
  header.append(archives);
});

globalThis.ambaBridge = {
  publish: (handle, token) => publishJob(handle, token),
  promptAndPublish,
  pickupPublishJob,
  preparePublishJob,
  indexPf2eNpcPacks,
  applyPackLookupToManifest,
  shouldSkipWguiActor,
  startEncounter: startEncounterFromApi,
  stopNarration,
  getAudioDiagnostics: () => getAudioDiagnostics(game),
  // Manual apply uses the same non-destructive path as authenticated polling.
  applyPlaylistPush: (push) => {
    if (!game.user?.isGM) throw new Error("Only a GM can apply AMBA playlists");
    return applyPlaylistPush(push, {
      playlists: game.playlists,
      Playlist: globalThis.Playlist,
      Folder: globalThis.Folder,
      game,
      folderForPath: (folderType, path) => folderForPath({ Folder: globalThis.Folder, game }, folderType, { source: {} }, path),
    });
  },
  listLocalCombatLogs: () => game.user?.isGM ? JSON.parse(JSON.stringify(combatArchives)) : [],
  openCombatArchive,
};


