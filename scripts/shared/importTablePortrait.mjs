/** Shared import-dialog portrait column (Wanderer's Guide Import + Foundry PF2 Import). */

export const PORTRAIT_FALLBACK_IMG = "icons/svg/mystery-man.svg";

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/**
 * @param {string} src
 * @param {string} name
 * @param {{ size?: number, fullSrc?: string|null, className?: string }} [opts]
 */
export function portraitThumbHtml(src, name, { size = 36, fullSrc = null, className = "wgi-portrait-thumb" } = {}) {
  const label = escapeHtml(name);
  const safeSrc = escapeHtml(src || PORTRAIT_FALLBACK_IMG);
  const full = fullSrc && fullSrc !== src ? ` data-full-src="${escapeHtml(fullSrc)}"` : "";
  return `<img class="${escapeHtml(className)}" src="${safeSrc}" alt="${label}" title="${label}" width="${size}" height="${size}" loading="lazy" decoding="async"${full}>`;
}

/** Thumbnail failed: try full art URL, then the mystery-man fallback. */
export function bindPortraitThumbFallbacks(root) {
  if (!root) return;
  for (const img of root.querySelectorAll("img.wgi-portrait-thumb")) {
    if (img.dataset.fpiBound) continue;
    img.dataset.fpiBound = "1";
    img.addEventListener("error", () => {
      const full = img.dataset.fullSrc;
      if (full && img.src !== full) {
        img.src = full;
        return;
      }
      if (img.src.endsWith(PORTRAIT_FALLBACK_IMG)) return;
      img.src = PORTRAIT_FALLBACK_IMG;
    });
  }
}
