// AMBA source identity is independent of an Actor's placement and current combat state.
function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  return JSON.stringify(value ?? null);
}

export function creatureSourceRevision(candidate) {
  const pf2 = candidate?.pf2e ?? {};
  const source = stableJson({
    actorType: candidate?.actorType ?? "npc", monsterId: pf2.monsterId ?? null,
    compendiumUuid: pf2.compendiumUuid ?? null, custom: Boolean(pf2.custom),
    stats: pf2.stats ?? null, statText: pf2.statText ?? null,
  });
  // Store only a change fingerprint, not the source text, on player-visible Actor flags.
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return "v1:" + (hash >>> 0).toString(16) + ":" + source.length;
}

export function creatureRefreshBlockReason(existing, candidate, nextKey) {
  const flags = existing?.flags?.["amba-bridge"] ?? {};
  const oldKey = flags.actorKey || (flags.monsterId != null ? "pf2:" + Number(flags.monsterId) : null)
    || (flags.compendiumUuid ? "pack:" + flags.compendiumUuid : null);
  if (oldKey && nextKey && oldKey !== nextKey) return "Creature source identity changed; review mechanics before replacing the existing Actor.";
  if (flags.sourceRevision?.startsWith?.("v1:") && flags.sourceRevision !== creatureSourceRevision(candidate)) {
    return "Creature source mechanics changed; review and refresh the existing Actor before republishing.";
  }
  return null;
}
