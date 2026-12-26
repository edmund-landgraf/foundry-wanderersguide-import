const SCOPE = "amba-bridge";
export function noteSourceSnapshot(data) {
  return {
    x: Number(data?.x ?? 0), y: Number(data?.y ?? 0),
    text: String(data?.text ?? ""), entryId: data?.entryId ?? null, pageId: data?.pageId ?? null,
    textureSrc: String(data?.texture?.src ?? ""),
    ...(data?.iconSize != null ? { iconSize: Number(data.iconSize) } : {}),
    ...(data?.fontSize != null ? { fontSize: Number(data.fontSize) } : {}),
  };
}

/** Sizes AMBA wrote before 0.2.5 (iconSize 40, Foundry's default font 32). A note still at these was never resized by the GM. */
const LEGACY_NOTE_SIZES = { iconSize: 40, fontSize: 32 };
/** Maintain the last applied baseline, not a proposed value the GM rejected.
 * Legacy notes without recorded source values require explicit review; their
 * existing fields are preserved rather than silently claiming ownership.
 */
export function prepareNoteRepublish(existing, desired) {
  const owned = existing.flags?.[SCOPE] ?? {};
  const current = noteSourceSnapshot(existing), next = noteSourceSnapshot(desired);
  const tracked = owned.noteSource;
  const prior = tracked && typeof tracked === "object" ? { ...tracked } : {
    ...(typeof owned.sourceX === "number" && typeof owned.sourceY === "number" && !owned.gmMoved
      ? { x: owned.sourceX, y: owned.sourceY } : {}),
    ...(typeof owned.sourceLabel === "string" && !owned.gmRenamed ? { text: owned.sourceLabel } : {}),
  };
  const patch = {}, baseline = { ...prior };
  const positionKnown = Number.isFinite(prior.x) && Number.isFinite(prior.y);
  const gmMoved = !positionKnown || current.x !== prior.x || current.y !== prior.y;
  if (!gmMoved) {
    if (current.x !== next.x || current.y !== next.y) { patch.x = next.x; patch.y = next.y; }
    baseline.x = next.x; baseline.y = next.y;
  }
  const gmRenamed = typeof prior.text !== "string" || current.text !== prior.text;
  if (!gmRenamed) {
    if (current.text !== next.text) patch.text = next.text;
    baseline.text = next.text;
  }
  // If the journal failed to publish, never unlink the existing Note.
  // A pin already linked to an AMBA journal can be retargeted when that journal
  // was the empty pin stub. A GM-chosen journal stays put.
  const linkStillOurs = Object.hasOwn(prior, "entryId") ? current.entryId === prior.entryId : !current.entryId;
  const retarget = desired.flags?.[SCOPE]?.replaceJournalLink === true
    && (linkStillOurs || !Object.hasOwn(prior, "entryId"));
  if (next.entryId && (linkStillOurs || retarget)) {
    if (current.entryId !== next.entryId) patch.entryId = next.entryId;
    baseline.entryId = next.entryId;
  }
  const pageStillOurs = Object.hasOwn(prior, "pageId") ? current.pageId === prior.pageId : !current.pageId;
  if (next.pageId && (pageStillOurs || retarget)) {
    if (current.pageId !== next.pageId) patch.pageId = next.pageId;
    baseline.pageId = next.pageId;
  }
  if (Object.hasOwn(prior, "textureSrc") && current.textureSrc === prior.textureSrc && next.textureSrc) {
    if (current.textureSrc !== next.textureSrc) patch["texture.src"] = next.textureSrc;
    baseline.textureSrc = next.textureSrc;
  }
  // Smaller pins: resize only a note whose size is still what AMBA last wrote.
  for (const key of ["iconSize", "fontSize"]) {
    if (next[key] == null) continue;
    const before = Object.hasOwn(prior, key) ? prior[key] : LEGACY_NOTE_SIZES[key];
    const now = existing?.[key] != null ? Number(existing[key]) : LEGACY_NOTE_SIZES[key];
    if (now !== before) continue;
    if (now !== next[key]) patch[key] = next[key];
    baseline[key] = next[key];
  }
  patch.flags = { ...existing.flags, [SCOPE]: { ...owned, ...desired.flags?.[SCOPE], noteSource: baseline, gmMoved, gmRenamed } };
  return patch;
}
