const active = new Map();
const history = [];
const HISTORY_LIMIT = 50;
let sequence = 0;

function now() {
  return new Date().toISOString();
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function remember(record) {
  history.unshift(copy(record));
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
}

export function registerAudio({ id, kind, src = "", status = "queued", key = null, detail = null } = {}) {
  const record = {
    id: id || `audio-${++sequence}`,
    kind: kind || "unknown",
    src: String(src || ""),
    status,
    key,
    detail,
    createdAt: now(),
    updatedAt: now(),
  };
  active.set(record.id, record);
  return record.id;
}

export function updateAudio(id, patch = {}) {
  const record = active.get(id);
  if (!record) return null;
  Object.assign(record, patch, { updatedAt: now() });
  return record;
}

export function finishAudio(id, status = "ended", detail = null) {
  const record = active.get(id);
  if (!record) return null;
  const finished = { ...record, status, detail, updatedAt: now() };
  active.delete(id);
  remember(finished);
  return finished;
}

export function listActiveAudio() {
  return copy([...active.values()]);
}

export function listAudioHistory() {
  return copy(history);
}

export function getAudioDiagnostics(game = globalThis.game) {
  return {
    active: listActiveAudio(),
    history: listAudioHistory(),
    foundry: {
      playing: [...(game?.audio?.playing?.values?.() ?? [])].map((sound) => ({ id: sound?.id ?? null, src: sound?.src ?? "", playing: sound?.playing ?? null })),
      pending: (Array.isArray(game?.audio?.pending) ? game.audio.pending : []).map((entry) => {
        const sound = entry?.sound ?? entry;
        return { id: sound?.id ?? null, src: sound?.src ?? "" };
      }),
    },
  };
}

export function clearAudioRegistry() {
  for (const id of active.keys()) finishAudio(id, "cleared", "runtime reset");
  history.length = 0;
}

