import { saveArtifactSnapshot } from "./artifactSnapshot.mjs";
import { saveChatSnapshot } from "./chatJournal.mjs";
import { postedReadAloudChat, postReadAloudChat } from "./chatPush.mjs";
import { readAloudMessageArt, startNarration } from "./narration.mjs";
import { applyPlaylistPush } from "./playlistPush.mjs";
import { importShopManifest } from "./shopPush.mjs";
import { applyPlayerJournalPush } from "./playerJournal.mjs";

function pendingUrl(baseUrl, pickup, worldUrl, suffix = "") {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  if (!pickup?.jobId || !pickup?.token || base !== String(pickup.baseUrl ?? "").replace(/\/+$/, "")) return null;
  let parsed;
  try { parsed = new URL(base); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const world = encodeURIComponent(String(worldUrl || globalThis.location?.origin || ""));
  return `${base}/api/foundry/pending-events${suffix}?jobId=${encodeURIComponent(pickup.jobId)}&world=${world}`;
}

async function requirePendingResponse(response) {
  if (!response.ok) {
    const error = new Error(`Foundry delivery pickup failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function pullPendingEvents(baseUrl, pickup, fetchImpl = globalThis.fetch, worldUrl = "") {
  const url = pendingUrl(baseUrl, pickup, worldUrl);
  if (!url) return [];
  const body = await requirePendingResponse(await fetchImpl(url, {
    headers: { "x-amba-foundry-job-token": pickup.token }, cache: "no-store", redirect: "error",
  }));
  return Array.isArray(body?.events) ? body.events.slice(0, 8) : [];
}

export async function acknowledgePendingEvent(baseUrl, pickup, event, fetchImpl = globalThis.fetch, worldUrl = "", result) {
  const url = pendingUrl(baseUrl, pickup, worldUrl, "/ack");
  if (!url || !event?.id || !event?.type || !event?.receipt) throw new Error("Missing Foundry delivery credential");
  const body = { id: event.id, type: event.type, receipt: event.receipt };
  if (event.type === "shop.push" && result !== undefined) body.result = result;
  await requirePendingResponse(await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-amba-foundry-job-token": pickup.token },
    body: JSON.stringify(body),
    redirect: "error",
  }));
}

/** Plain JSON safe to send as a shop.push ACK (never Foundry document instances). */
export function shopAckResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["Import failed."] };
  }
  const raw = value;
  const errors = Array.isArray(raw.errors)
    ? raw.errors.filter((line) => typeof line === "string").slice(0, 80)
    : [];
  const items = Array.isArray(raw.items)
    ? raw.items.map((row) => {
      if (!row || typeof row !== "object") return null;
      const action = typeof row.action === "string" ? row.action : null;
      if (!action) return null;
      return {
        action,
        ...(typeof row.slug === "string" ? { slug: row.slug } : {}),
        ...(typeof row.name === "string" ? { name: row.name } : {}),
        ...(typeof row.pack === "string" ? { pack: row.pack } : {}),
        ...(row.custom === true ? { custom: true } : {}),
      };
    }).filter(Boolean).slice(0, 400)
    : [];
  const folder = raw.folder && typeof raw.folder === "object" && !Array.isArray(raw.folder)
    ? {
      id: typeof raw.folder.id === "string" ? raw.folder.id : null,
      name: typeof raw.folder.name === "string" ? raw.folder.name : null,
    }
    : null;
  const actorRaw = raw.actor && typeof raw.actor === "object" && !Array.isArray(raw.actor) ? raw.actor : null;
  const actorAction = typeof actorRaw?.action === "string" ? actorRaw.action.slice(0, 40) : "";
  const actor = actorAction
    ? {
      action: actorAction,
      id: typeof actorRaw.id === "string" ? actorRaw.id.slice(0, 80) : null,
      name: typeof actorRaw.name === "string" ? actorRaw.name.slice(0, 200) : null,
      ...(Number.isInteger(actorRaw.items) ? { items: actorRaw.items } : {}),
    }
    : null;
  const ok = raw.ok === false || errors.length > 0
    ? false
    : raw.ok === true || items.length > 0 || folder != null || actor != null;
  return {
    ok,
    ...(folder ? { folder } : {}),
    ...(items.length ? { items } : {}),
    ...(errors.length ? { errors } : {}),
    ...(actor ? { actor } : {}),
  };
}

/** Transport-independent typed dispatcher. Playlist payloads stage or update native
 * Playlist documents; `play: true` is honored by applyPlaylistPush after staging. */
export async function dispatchPendingEvent(event, context = {}) {
  if (!event || typeof event !== "object" || !event.payload || typeof event.payload !== "object") {
    throw new Error("Malformed Foundry delivery event");
  }
  if (event.type === "chat.push") {
    if (event.payload.id !== event.id) throw new Error("Read-aloud delivery identity mismatch");
    // A pickup can be redelivered when the 60-second lease expires before its ACK
    // reaches AMBA. The chat card is idempotent, but narration is not; never replay
    // the audio (or its shared artwork) for an already-posted push.
    const duplicate = Boolean((context.postedReadAloudChat ?? postedReadAloudChat)(event.payload.id));
    if (duplicate) console.info("amba-bridge | audio", new Date().toISOString(), "duplicate chat push skipped", { eventId: event.id });
    const message = await (context.postReadAloudChat ?? postReadAloudChat)(event.payload, context.scene, { includeGm: true });
    const text = typeof event.payload.text === "string" ? event.payload.text.trim() : "";
    if (!duplicate && event.payload.narrate === true && text) {
      const start = context.startNarration ?? startNarration;
      const voiceId = typeof event.payload.voiceId === "string" ? event.payload.voiceId : undefined;
      const rate = typeof event.payload.rate === "number" ? event.payload.rate : undefined;
      void Promise.resolve(start(text, {
        chooseVoice: false,
        voiceId,
        rate,
        key: message?.id ? "chat:" + message.id : (event.payload.id ? "chat:" + event.payload.id : null),
        // postReadAloudChat already shared payload art with the chat card.
        // Passing it again opens a second player ImagePopout for the same image.
        art: event.payload.imageUrl ? null : () => readAloudMessageArt(message),
      })).catch((err) => console.warn("amba-bridge | chat narration", err));
    }
    if (event.payload.source) {
      await (context.saveChatSnapshot ?? saveChatSnapshot)(event.payload, context);
    }
    return message;
  }
  if (event.type === "playlist.push") {
    return (context.applyPlaylistPush ?? applyPlaylistPush)(event.payload, context.playlistContext);
  }
  if (event.type === "shop.push") {
    return (context.importShopManifest ?? importShopManifest)(event.payload.manifest, context.game);
  }
  if (event.type === "journal.push") {
    if (event.payload.card) {
      const { card, id, createdAt } = event.payload;
      return (context.saveArtifactSnapshot ?? saveArtifactSnapshot)({ ...card, id, createdAt }, context);
    }
    return (context.applyPlayerJournalPush ?? applyPlayerJournalPush)(event.payload, context);
  }
  throw new Error(`Unsupported Foundry delivery event: ${String(event.type ?? "missing")}`);
}

/** Process every leased event independently. ACK only after its native action
 * succeeds, so one malformed or failed event cannot consume or block another. */
export async function processPendingEvents(events, context = {}) {
  const results = [];
  for (const event of Array.isArray(events) ? events.slice(0, 8) : []) {
    try {
      const dispatchResult = await dispatchPendingEvent(event, context);
      if (event.type === "shop.push") {
        await context.acknowledge(event, shopAckResult(dispatchResult));
      } else {
        await context.acknowledge(event);
      }
      results.push({ id: event?.id, type: event?.type, ok: true });
    } catch (error) {
      if (event?.type === "shop.push") {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await context.acknowledge(event, { ok: false, errors: [message] });
        } catch (ackErr) {
          context.onError?.(event, ackErr);
          results.push({ id: event?.id, type: event?.type, ok: false, error: ackErr });
          continue;
        }
        context.onError?.(event, error);
        results.push({ id: event?.id, type: event?.type, ok: false, error });
        continue;
      }
      context.onError?.(event, error);
      results.push({ id: event?.id, type: event?.type, ok: false, error });
    }
  }
  return results;
}
