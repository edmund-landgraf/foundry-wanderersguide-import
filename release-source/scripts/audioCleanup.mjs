/**
 * Foundry can queue one-off sounds until the browser's first audio gesture.
 * Remove matching entries from that queue before stopping live sounds; otherwise
 * a sound stopped before unlock can start later with no owner left to stop it.
 */
export function pendingAudioSounds(game = globalThis.game) {
  const pending = game?.audio?.pending;
  if (!Array.isArray(pending)) return [];
  return pending.map((entry) => entry?.sound ?? entry).filter(Boolean);
}

export function cancelPendingAudio(game, matches) {
  const pending = game?.audio?.pending;
  if (!Array.isArray(pending) || typeof matches !== "function") return [];
  const cancelled = [];
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const entry = pending[index];
    const sound = entry?.sound ?? entry;
    if (!sound || !matches(sound)) continue;
    pending.splice(index, 1);
    cancelled.push(sound);
  }
  return cancelled;
}
