const SCOPE = "amba-bridge";
export const DEFAULT_TOKEN = "icons/svg/mystery-man.svg";

/** Foundry-relative image paths only; never use a failed remote URL or executable scheme. */
export function localTokenImage(value) {
  if (typeof value !== "string" || !value || /[:?#\\\\\s]/.test(value) || value.startsWith("/") ||
      value.split("/").some(part => part === ".." || part === ".") ||
      !/\.(?:png|jpe?g|webp|gif|svg|avif)$/i.test(value)) return null;
  return value;
}
function defaultImage(value) {
  return /(?:^|\/)(?:mystery-man|npc|hazard)\.svg$/i.test(value);
}
export async function chooseTokenImage({ mode, art, uploadLetter, warn, preferArt = false }) {
  const available = art.map(localTokenImage).find(value => value && !defaultImage(value));
  // preferArt: a hazard image wins over the numbered letter, even when letter mode is on.
  if ((mode !== false || preferArt) && available) return { src: available, source: "art" };
  // Undefined mode preserves the actor's normal texture, without generating numbered art.
  if (mode !== undefined) {
    try {
      const letter = localTokenImage(await uploadLetter());
      if (letter) return { src: letter, source: "letter" };
    } catch { /* handled by warning and built-in fallback */ }
    warn?.("Numbered token artwork could not be uploaded; using the built-in default texture.");
  }
  return { src: DEFAULT_TOKEN, source: "default" };
}
const identity = row => {
  const flags = row?.flags?.[SCOPE];
  if (!flags?.moduleId || !flags?.tokenKey) return null;
  return JSON.stringify([flags.moduleId, flags.tokenKey]);
};
function liveTokens(scene) {
  const collection = scene.tokens;
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection?.contents)) return collection.contents;
  return null;
}

/** Retry only missing exact AMBA identities after reconciling the live collection.
 * Never retry an ambiguous result when the live collection cannot be inspected.
 */
export async function createMissingTokens(scene, rows, { report, fail }) {
  const found = new Map();
  const observe = docs => {
    for (const doc of docs ?? []) {
      const key = identity(doc);
      if (key) found.set(key, doc);
    }
  };
  const reconcile = () => {
    const live = liveTokens(scene);
    if (!live) return false;
    observe(live);
    return true;
  };
  const attempt = async batch => {
    try { observe(await scene.createEmbeddedDocuments("Token", batch)); }
    catch { /* a rejected request can still have committed some rows */ }
    return reconcile();
  };
  const initial = rows.filter(row => identity(row));
  for (const row of rows.filter(row => !identity(row))) fail(row, "Missing stable AMBA token identity; creation deferred.");
  if (!initial.length) return;
  reconcile();
  const pending = initial.filter(row => !found.has(identity(row)));
  const canRetry = pending.length ? await attempt(pending) : true;
  for (const row of pending) {
    const key = identity(row);
    if (found.has(key)) continue;
    if (!canRetry || !reconcile()) {
      fail(row, "Token creation outcome could not be reconciled; retry publish after inspecting the scene.");
      continue;
    }
    if (found.has(key)) continue;
    const known = await attempt([row]);
    if (found.has(key)) continue;
    if (!known || !reconcile()) {
      fail(row, "Token creation outcome could not be reconciled.");
      continue;
    }
    if (found.has(key)) continue;
    const fallback = { ...row, texture: { ...row.texture, src: DEFAULT_TOKEN },
      flags: { ...row.flags, [SCOPE]: { ...row.flags[SCOPE], tokenSource: "default" } } };
    // Foundry v14 uses texture.src; do not add legacy img or discard texture transforms.
    if (row.texture?.src !== DEFAULT_TOKEN) await attempt([fallback]);
    if (!found.has(key)) fail(row, "Foundry did not create the token, including safe fallback.");
  }
  for (const row of initial) {
    const token = found.get(identity(row));
    if (token && pending.includes(row)) report(token);
  }
}
