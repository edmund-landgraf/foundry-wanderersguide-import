// Keep in step with src/shared/vttPublish/publishCompatibility.ts; parity is regression-tested.
export const PUBLISH_PROTOCOL = 2;

export function installedBridgeVersion(gameLike = globalThis.game) {
  const version = gameLike?.modules?.get?.("amba-bridge")?.version;
  return typeof version === "string" ? version : "";
}

function stableVersion(value) {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return null;
  const parts = value.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function bridgeMeetsMinimum(version, minimum) {
  const actual = stableVersion(version);
  const required = stableVersion(minimum);
  if (!actual || !required) return false;
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== required[i]) return actual[i] > required[i];
  }
  return true;
}

/** Advisory only; never reject a job based on version metadata. */
export function publishCompatibilityWarnings(job, gameLike = globalThis.game) {
  if (job?.kind === "collect-positions") return [];
  const warnings = Array.isArray(job?.compatibilityWarnings)
    ? job.compatibilityWarnings.filter(w => typeof w === "string") : [];
  const contract = job?.publishCompatibility;
  if (!contract) {
    warnings.push("AMBA server did not report publish compatibility. Verify the server version; publishing remains available.");
  } else {
    if (contract.protocol !== PUBLISH_PROTOCOL) warnings.push("AMBA and Bridge report different publish protocols. Review the export; publishing remains available.");
    if (!stableVersion(contract.recommendedBridgeVersion)) {
      warnings.push("AMBA did not report a valid recommended Bridge version. Publishing remains available.");
    } else if (!bridgeMeetsMinimum(installedBridgeVersion(gameLike), contract.recommendedBridgeVersion)) {
      warnings.push("AMBA recommends Bridge " + contract.recommendedBridgeVersion + " or newer. Publishing remains available.");
    }
  }
  return [...new Set(warnings)];
}
export function warnPublishCompatibility(job, gameLike = globalThis.game) {
  const warnings = publishCompatibilityWarnings(job, gameLike);
  if (warnings.length) {
    console.warn("amba-bridge | publish compatibility advisory", warnings);
    try { globalThis.ui?.notifications?.warn?.("AMBA publish compatibility: " + warnings.join(" ")); }
    catch { /* Notification failure is nonblocking. */ }
  }
  return warnings;
}
