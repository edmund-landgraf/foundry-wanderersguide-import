/**
 * Token art, ported from the Owlbear importer's tokenSvg.js and monsterLabels.js.
 * Foundry renders SVG textures natively, so letter tokens stay .svg.
 */
export const TOKEN_COLORS = ["#7c3aed", "#45c7d8", "#78f05b", "#ffd23c", "#d46bef", "#ff4e4e", "#ff7a2f", "#2d6aef"];
export const PC_TOKEN_COLOR = "#7c3aed";

function escapeXml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function glyphText(x, y, size, stroke, fill, strokeColor, glyph) {
  return `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" font-family="Arial, Helvetica, sans-serif" font-size="${size}" font-weight="800" fill="${fill}" stroke="${strokeColor}" stroke-width="${stroke}" paint-order="stroke fill">${escapeXml(glyph)}</text>`;
}

function tokenGlyphs(text, size, textFill = "#ffffff", textStroke = "#1f160f") {
  const glyphs = Array.from(text || "?");
  const fill = escapeXml(textFill);
  const stroke = escapeXml(textStroke);
  if (glyphs.length <= 1) return glyphText(256, 282, size, 12, fill, stroke, glyphs[0] || "?");
  const hasSubscript = glyphs.length >= 4;
  const main = glyphs.slice(0, hasSubscript ? 3 : glyphs.length);
  if (hasSubscript && main.length === 3) {
    return [
      glyphText(212, 282, 250, 12, fill, stroke, main[0]),
      glyphText(323, 226, 96, 8, fill, stroke, main[1]),
      glyphText(323, 310, 96, 8, fill, stroke, main[2]),
      glyphText(374, 326, 148, 6, fill, stroke, glyphs[3]),
    ].join("");
  }
  const primarySize = Math.max(250, size);
  const secondarySize = main.length === 2 ? 142 : 120;
  const primaryWidth = primarySize * 0.62;
  const secondaryWidth = secondarySize * 0.62;
  const total = primaryWidth + secondaryWidth * (main.length - 1);
  let x = 256 - total / 2 + (main.length >= 3 ? 26 : 0);
  const parts = [glyphText(x + primaryWidth / 2, 282, primarySize, 12, fill, stroke, main[0])];
  x += primaryWidth;
  for (const glyph of main.slice(1)) {
    parts.push(glyphText(x + secondaryWidth / 2, 286, secondarySize, 8, fill, stroke, glyph));
    x += secondaryWidth;
  }
  return parts.join("");
}

function svgId(prefix, seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${prefix}-${h.toString(36)}`;
}

export function monsterTokenSvg({ label, name, color = "#7c3aed", fontSize = 170, textFill, textStroke }) {
  const title = escapeXml(name || label || "Monster");
  const fill = escapeXml(color);
  const fillId = svgId("fill", `${label}|${name}|${color}`);
  const shadowId = svgId("shadow", `${label}|${name}|${color}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><defs><radialGradient id="${fillId}" cx="35%" cy="28%" r="70%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.95"/><stop offset="42%" stop-color="${fill}" stop-opacity="0.94"/><stop offset="100%" stop-color="#1f160f" stop-opacity="0.98"/></radialGradient><filter id="${shadowId}" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="12" stdDeviation="10" flood-color="#000000" flood-opacity="0.35"/></filter></defs><title>${title}</title><circle cx="256" cy="256" r="222" fill="url(#${fillId})" stroke="#21170f" stroke-width="24" filter="url(#${shadowId})"/><circle cx="256" cy="256" r="184" fill="none" stroke="#f7efe2" stroke-opacity="0.62" stroke-width="8"/>${tokenGlyphs(label || "?", Number(fontSize) || 280, textFill, textStroke)}</svg>`;
}

export function letterTokenSvg({ label, name, color = PC_TOKEN_COLOR, fontSize = 300 }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><title>${escapeXml(name || label || "PC")}</title><circle cx="256" cy="256" r="230" fill="${escapeXml(color)}" stroke="#ffffff" stroke-width="14"/><text x="256" y="278" text-anchor="middle" dominant-baseline="middle" font-family="Georgia, serif" font-size="${Number(fontSize) || 300}" font-weight="700" fill="#ffffff">${escapeXml(label || "?")}</text></svg>`;
}

export function firstLetterLabel(name) {
  const match = String(name ?? "").trim().match(/[a-z]/i);
  return match ? match[0].toUpperCase() : "?";
}

const SKIP_WORDS = new Set(["the", "of", "a", "an", "elite", "weak"]);

function significantWords(name) {
  return String(name ?? "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9 ]+/gi, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w && !SKIP_WORDS.has(w.toLocaleLowerCase()));
}

export function labelBaseFromName(name) {
  const parts = significantWords(name);
  return parts.length ? parts.map((w) => w[0].toUpperCase()).join("") : "M";
}

function disambiguatedBase(name, base, used) {
  const parts = significantWords(name);
  const last = parts[parts.length - 1] ?? "";
  for (let i = 1; i < last.length; i += 1) {
    const candidate = `${base}${last.slice(1, i + 1)}`;
    if (!used.has(candidate)) return candidate;
  }
  let suffix = 2;
  while (used.has(`${base}${suffix}`)) suffix += 1;
  return `${base}${suffix}`;
}

export function labelBasesForNames(names) {
  const bases = names.map(labelBaseFromName);
  const counts = new Map();
  for (const b of bases) counts.set(b, (counts.get(b) ?? 0) + 1);
  const used = new Set();
  return names.map((name, i) => {
    const base = bases[i];
    if (counts.get(base) === 1 && !used.has(base)) {
      used.add(base);
      return base;
    }
    const next = used.has(base) ? disambiguatedBase(name, base, used) : base;
    used.add(next);
    return next;
  });
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";

export function numberedLabel(base, index, count = 2) {
  if (count <= 1) return base;
  return `${base}${String(index + 1).split("").map((d) => SUBSCRIPT_DIGITS[d] ?? d).join("")}`;
}

export function labelFontSize(label) {
  const n = Array.from(label).length;
  if (n <= 2) return 250;
  if (n === 3) return 190;
  return 150;
}
