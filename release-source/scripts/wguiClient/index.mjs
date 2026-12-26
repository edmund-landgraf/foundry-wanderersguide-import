const FLAG_SCOPE = "amba-bridge";

export function findCampaignUrl(base) {
  return `${base.replace(/\/$/, "")}/functions/v1/find-campaign`;
}

export function findCharacterUrl(base) {
  return `${base.replace(/\/$/, "")}/functions/v1/find-character`;
}

export function createEncounterUrl(base) {
  return `${base.replace(/\/$/, "")}/functions/v1/create-encounter`;
}

export async function lookupCampaign(base, joinKey, gmAccessToken) {
  const response = await fetch(findCampaignUrl(base), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${gmAccessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ join_key: joinKey }),
  });
  if (!response.ok) throw new Error("Campaign lookup failed");
  return response.json();
}

export async function loadRoster(base, campaignId, gmAccessToken) {
  const response = await fetch(findCharacterUrl(base), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${gmAccessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ campaign_id: campaignId }),
  });
  if (!response.ok) throw new Error("Roster read requires an authenticated campaign GM session");
  return response.json();
}

export function pcActorFlags(campaignId, pcId) {
  return {
    [FLAG_SCOPE]: {
      origin: "wgui",
      wguiCampaignId: String(campaignId),
      wguiPcId: String(pcId),
    },
  };
}

const localTranscripts = new Map();
const MAX_EVENTS = 100;
const copy = (value) => JSON.parse(JSON.stringify(value));

export function restoreLocalCaptures(rows) {
  localTranscripts.clear();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.foundryCombatId || !Array.isArray(row.events)) continue;
    localTranscripts.set(row.foundryCombatId, copy({ ...row, events: row.events.slice(-MAX_EVENTS) }));
  }
}

export function activeLocalCaptures() {
  return copy([...localTranscripts.values()]);
}

export function startLocalCapture(combat) {
  if (!combat?.id || localTranscripts.has(combat.id)) return false;
  localTranscripts.set(combat.id, {
    foundryCombatId: combat.id,
    foundrySceneId: combat.sceneId ?? null,
    startedAt: new Date().toISOString(),
    events: [],
  });
  return true;
}

/** Do not capture chat HTML, arbitrary flags, GM whispers, blind rolls or hidden content. */
export function captureChat(combatId, message, participants, round) {
  const bucket = localTranscripts.get(combatId);
  if (!bucket || !message?.id || message.blind || message.isContentVisible !== true ||
      (message.whisper?.length ?? message.whisper?.size ?? 0) > 0) return false;
  if (message.speaker?.scene && bucket.foundrySceneId && message.speaker.scene !== bucket.foundrySceneId) return false;
  const rows = Array.isArray(participants) ? participants : [];
  const speaker = message.speaker ?? {};
  if (!rows.some((row) => speaker.token ? row.tokenId === speaker.token : speaker.actor && row.actorId === speaker.actor)) return false;
  if (bucket.events.some((row) => row.messageId === message.id)) return false;
  const rolls = Array.from(message.rolls ?? []).slice(0, 10).filter((roll) => Number.isFinite(roll?.total));
  if (!rolls.length) return false;
  bucket.events.push({
    messageId: message.id,
    at: new Date().toISOString(),
    round: Number(round) || 1,
    speaker: { alias: String(speaker.alias ?? "").slice(0, 100), actor: speaker.actor ?? null, token: speaker.token ?? null },
    rolls: rolls.map((roll) => ({ total: roll.total, formula: String(roll.formula ?? "").slice(0, 160) })),
  });
  if (bucket.events.length > MAX_EVENTS) bucket.events.shift();
  return true;
}

export function archiveLocalTranscript(combat) {
  const bucket = localTranscripts.get(combat.id);
  if (!bucket) return null;
  localTranscripts.delete(combat.id);
  if (!bucket.events.length) return null;
  return copy({
    exportId: `${combat.id}:${bucket.startedAt}`,
    worldId: combat.worldId,
    foundryCombatId: combat.id,
    foundrySceneId: bucket.foundrySceneId,
    startedAt: bucket.startedAt,
    endedAt: new Date().toISOString(),
    rounds: combat.round ?? 1,
    combatants: combat.combatants ?? [],
    transcript: bucket.events,
    // Only identifiers, never credentials.
    ...(combat.wguiEncounterId != null && combat.wguiCampaignId != null ? {
      wguiEncounterId: combat.wguiEncounterId, wguiCampaignId: combat.wguiCampaignId,
    } : {}),
  });
}

export function mergeCombatLog(existingMeta, log) {
  const meta = { ...(existingMeta ?? {}) };
  const foundry = meta.foundry && typeof meta.foundry === "object" ? { ...meta.foundry } : {};
  const logs = Array.isArray(foundry.combat_logs) ? [...foundry.combat_logs] : [];
  const key = log.exportId ?? `${log.worldId}:${log.foundryCombatId}`;
  if (!logs.some((row) => row && (row.exportId ?? `${row.worldId}:${row.foundryCombatId}`) === key)) {
    logs.push(log);
  }
  foundry.combat_logs = logs;
  meta.foundry = foundry;
  return meta;
}

// Only the configured project-owned WGUI host receives the GM credential.
// Never accept an arbitrary base from a Combat flag or an archive.
export const WGUI_ARCHIVE_URL = "https://amba.wandersguide.site/functions/v1/wgui-ext-append-foundry-combat-archive";
export function archiveUploadPayload(log, mapping) {
  const campaign_id = Number(mapping?.campaignId), encounter_id = Number(mapping?.encounterId);
  if (!Number.isSafeInteger(campaign_id) || campaign_id <= 0 || !Number.isSafeInteger(encounter_id) || encounter_id <= 0)
    throw new Error("Choose valid campaign and encounter IDs.");
  if (!log?.worldId || !log?.exportId || !log?.foundryCombatId || !Array.isArray(log.transcript) || !log.transcript.length || log.transcript.length > 100)
    throw new Error("Invalid local combat archive.");
  const archive = {
    worldId: log.worldId, exportId: log.exportId, foundryCombatId: log.foundryCombatId,
    foundrySceneId: log.foundrySceneId ?? null, startedAt: log.startedAt, endedAt: log.endedAt, rounds: log.rounds,
    transcript: log.transcript.map(row => ({
      messageId: row.messageId, at: row.at, round: row.round,
      speaker: { alias: row.speaker?.alias ?? "", actor: row.speaker?.actor ?? null, token: row.speaker?.token ?? null },
      rolls: (row.rolls ?? []).map(roll => ({ total: roll.total, formula: roll.formula ?? "" })),
    })),
  };
  const body = { campaign_id, encounter_id, archive };
  if (new TextEncoder().encode(JSON.stringify(body)).length > 60 * 1024)
    throw new Error("This archive exceeds the safe upload size; local archive retained.");
  return body;
}
/** One explicit authenticated append. Never send actor sheets, secrets, or replacement combatants. */
export async function saveCombatLogToWgui(options = {}) {
  const { log, mapping, apiKey, fetchImpl = globalThis.fetch } = options;
  if (!log || typeof apiKey !== "string" || !apiKey.trim()) throw new Error("WGUI append-only upload requires a reviewed archive and GM credential.");
  const body = archiveUploadPayload(log, mapping);
  const response = await fetchImpl(WGUI_ARCHIVE_URL, {
    method: "POST", headers: { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), credentials: "omit", redirect: "error", cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`WGUI archive upload failed (${response.status}); retry the same archive and destination.`);
  const result = await response.json();
  const receipt = result?.data;
  if (result?.status !== "success" || typeof receipt?.receipt !== "string" || !/^[a-f0-9-]{36}$/i.test(receipt.receipt) ||
      receipt.worldId !== log.worldId || receipt.exportId !== log.exportId ||
      Number(receipt.campaignId) !== body.campaign_id || Number(receipt.encounterId) !== body.encounter_id)
    throw new Error("WGUI did not return a matching archive receipt; retry the same archive and destination.");
  return { receipt: receipt.receipt, worldId: receipt.worldId, exportId: receipt.exportId,
    campaignId: body.campaign_id, encounterId: body.encounter_id, idempotent: receipt.idempotent === true };
}
