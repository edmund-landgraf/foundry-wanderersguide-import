import { exportPublishedCompendiums } from "./compendiumExport.mjs";
import { warnPublishCompatibility } from "./publishCompatibility.mjs";
import { ACT_TOC_KIND, applyRoomReminder, upsertActToc } from "./actJournals.mjs";
import { fileNpcPrivateCompanions, migrateNpcPrivateNotes, narrativeNpcActorSystem, resetBridgeGrants } from "./npcPrivacy.mjs";
import { privateRollGuidanceOwnership } from "./rollTablePresentation.mjs";
import { applyPlaylistPush } from "./playlistPush.mjs";
import {
  creatureActorKey,
  creatureActorName,
  findActorForCandidate,
  findDocumentByUpsertKey,
  foundryTokenSrc,
  hazardCreatePayload,
  itemCreatePayload,
  keepHigherRuneRanks,
  validStandaloneRuleSystem,
  noteCreatePayload,
  monsterIdFromMediaUrl,
  npcCreatePayload,
  pf2eNpcSystem,
  strikeItems,
  preparePublishJob,
  explicitSceneSize,
  sceneCreatePayload,
  existingGridPatch,
  foundryImageSrc,
  lootCreatePayload,
  lootDescriptionHtml,
  safeHttpOrigin,
  worldHasWguiCharacters,
  shouldSkipWguiActor,
  stripEncounterCountFromName,
  tokenAlreadyPublished,
} from "./index.mjs";
import { ensureDir, existingDataFile, importCreatureArt, unlockPf2Art, invalidatePf2ArtUnlock, monsterArtPath, uploadToData } from "./art.mjs";
import {
  TOKEN_COLORS,
  firstLetterLabel,
  labelBasesForNames,
  labelFontSize,
  letterTokenSvg,
  monsterTokenSvg,
  numberedLabel,
} from "./tokens.mjs";
import { buildFoundryJournalText, collectJournalImageSources, fullerJournalTitle, rewriteJournalImageRefs, sourceNeedsJournalGmSplit } from "./journalText.mjs";
import { creatureSourceRevision, creatureRefreshBlockReason } from "./creatureRevision.mjs";
import { actorInStartedCombat, reviewAndApplyTypedCreatureRefresh, tagTypedStrikes, typedMechanicsBaseline } from "./creatureRefresh.mjs";

import { completeAmbaActor, pf2eSlugSets } from "./statBlockComplete.mjs";
import { sanitizeLootItemLinks } from "./lootUuid.mjs";
import { createReferenceResolver, enrichMappedSource, enrichJournalPageReferences, sourceReference } from "./references.mjs";
import { buildJournalDocumentLinkIndex, enrichJournalPageDocumentLinks } from "./journalDocumentLinks.mjs";
import { enrichFoundryMechanics } from "./inlineMechanics.mjs";
import { chooseTokenImage, createMissingTokens, localTokenImage } from "./tokenFallback.mjs";

import { noteSourceSnapshot, prepareNoteRepublish } from "./noteSync.mjs";
import { linkSpecialAmmunition } from "./ammoLinkage.mjs";
import { syncJournalPinRegions } from "./journalPinTrigger.mjs";

const FLAG_SCOPE = "amba-bridge";
const DEFAULT_SCENE = { cellSize: 100, columns: 30, rows: 20 };
const ACTIVE = (c) => c.status !== "skipped-by-selection" && c.status !== "unsupported";

function contents(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  return collection.contents ?? Array.from(collection);
}

/** Foundry v14 document classes live on foundry.documents. The old globals are not all there. */
function foundryDocumentClass(env, name) {
  const provided = env?.[name];
  if (typeof provided?.create === "function") return provided;
  const fromFoundry = globalThis.foundry?.documents?.[name];
  if (typeof fromFoundry?.create === "function") return fromFoundry;
  const fromConfig = globalThis.CONFIG?.[name]?.documentClass;
  if (typeof fromConfig?.create === "function") return fromConfig;
  // Test doubles and older hosts may still inject the document class explicitly.
  // Do not discover it from the legacy global namespace at runtime.
  return undefined;
}

function foundryFromUuid(env) {
  return env?.fromUuid
    ?? globalThis.foundry?.utils?.fromUuid
    ?? globalThis.fromUuid;
}

function foundryFilePicker(env) {
  return env?.FilePicker
    ?? globalThis.foundry?.applications?.apps?.FilePicker?.implementation;
}

function foundryConst() {
  return globalThis.foundry?.CONST ?? globalThis.CONST ?? {};
}

/** Copy document data into a plain object. Assigning folder on an NPCPF2e throws: it has only a getter. */
function plainRecord(value) {
  if (!value || typeof value !== "object") return {};
  const raw = typeof value.toObject === "function" && typeof value.update === "function" ? value.toObject() : value;
  try {
    return JSON.parse(JSON.stringify(raw));
  } catch {
    return { ...raw };
  }
}

function withFlags(data, candidate, extra = {}) {
  return {
    ...data,
    flags: {
      ...(data.flags ?? {}),
      [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), ...(candidate.provenance ?? {}), ambaId: candidate.ambaId, ...extra },
    },
  };
}

/** Parse a pickup URL, "jobId:token", or an object { jobId, token }. A URL names the server that created the job. */
export function parseJobHandle(handle, maybeToken) {
  if (handle && typeof handle === "object" && !Array.isArray(handle)) return { jobId: handle.jobId, token: handle.token };
  const text = String(handle ?? "").trim();
  if (/^https?:\/\//i.test(text)) {
    const url = new URL(text);
    const jobId = url.pathname.split("/").filter(Boolean).pop();
    const token = url.searchParams.get("token") || (maybeToken ? String(maybeToken) : "");
    if (!jobId || !token) throw new Error("Publish link is missing the job id or token");
    return { jobId, token, baseUrl: url.origin };
  }
  if (maybeToken) return { jobId: text, token: String(maybeToken) };
  const [jobId, token] = text.split(":");
  if (!jobId || !token) throw new Error("Expected a publish handle like <jobId>:<token>");
  return { jobId, token };
}

export function absoluteAssetUrl(baseUrl, url) {
  if (typeof url !== "string") return undefined;
  const raw = url.trim();
  if (!raw) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password || parsed.hash) return undefined;
    return parsed.href;
  }
  const origin = safeHttpOrigin(baseUrl);
  if (!origin) return undefined;
  if (raw.includes("\\") || raw.includes("#") || raw.includes("?") || raw.split("/").includes("..")) return undefined;
  return `${origin}${raw.startsWith("/") ? raw : `/${raw}`}`;
}

/**
 * Normalized point (0-1 of the map image) to Foundry canvas coordinates. Scene documents
 * live in padded canvas space, so the image starts at dimensions.sceneX/sceneY.
 */
export function sceneCanvasPoint(scene, nx, ny) {
  const d = scene?.dimensions;
  const sceneWidth = Number(d?.sceneWidth);
  const sceneHeight = Number(d?.sceneHeight);
  if (sceneWidth > 0 && sceneHeight > 0) {
    return { x: (Number(d.sceneX) || 0) + nx * sceneWidth, y: (Number(d.sceneY) || 0) + ny * sceneHeight };
  }
  const width = Number(scene?.width) > 0 ? Number(scene.width) : DEFAULT_SCENE.columns * DEFAULT_SCENE.cellSize;
  const height = Number(scene?.height) > 0 ? Number(scene.height) : DEFAULT_SCENE.rows * DEFAULT_SCENE.cellSize;
  return { x: nx * width, y: ny * height };
}

/** Remove exact content duplicates; a shared heading outline is not page identity. */
export function uniqueJournalPages(pages) {
  const seen = new Set();
  const kept = [];
  for (const page of pages ?? []) {
    const key = journalPageContentKey(page);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(page);
  }
  return kept;
}

const GM_VISIBILITY_CLASS = /(?:^|\s)(?:gm-only|gm-note|secret|spoiler)(?:\s|$)/i;

/** Separate GM-class HTML from the player page. A CSS class is not an access check. */
export function splitGmHtml(html) {
  const source = typeof html === "string" ? html : "";
  if (!/gm-only|gm-note|secret|spoiler/i.test(source)) return { player: source, gm: "" };
  const gmChunks = [];
  const tagRe = /<\/?([a-zA-Z][\w:-]*)\b[^>]*>/g;
  let out = "";
  let last = 0;
  let skipping = null;
  for (let match = tagRe.exec(source); match; match = tagRe.exec(source)) {
    const full = match[0];
    const name = match[1].toLowerCase();
    const isClose = full.startsWith("</");
    if (skipping) {
      if (!isClose && name === skipping.name) skipping.depth += 1;
      else if (isClose && name === skipping.name) {
        skipping.depth -= 1;
        if (skipping.depth === 0) {
          gmChunks.push(source.slice(skipping.start, tagRe.lastIndex));
          last = tagRe.lastIndex;
          skipping = null;
        }
      }
      continue;
    }
    if (isClose || !tagHasGmClass(full)) continue;
    out += source.slice(last, match.index);
    if (/\/>\s*$/.test(full)) {
      gmChunks.push(full);
      last = tagRe.lastIndex;
      continue;
    }
    skipping = { name, depth: 1, start: match.index };
  }
  if (!skipping) out += source.slice(last);
  else gmChunks.push(source.slice(skipping.start)); // malformed private markup fails closed
  return { player: out.trim(), gm: gmChunks.join("\n") };
}

function tagHasGmClass(tag) {
  const quoted = tag.match(/\bclass\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return GM_VISIBILITY_CLASS.test(quoted?.[2] ?? quoted?.[3] ?? quoted?.[4] ?? "");
}

async function stampJournalPage(page, candidate, env) {
  const prepared = foundryJournalPage(page);
  const referenced = prepared && env?.referenceResolver ? await enrichJournalPageReferences(prepared, env.referenceResolver) : prepared;
  const data = referenced && env?.journalDocumentLinks
    ? enrichJournalPageDocumentLinks(referenced, env.journalDocumentLinks, { sourcePage: page, candidate })
    : referenced;
  if (!data) return null;
  data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { pageKey: page?.sourceId || data.name, source: candidate.ambaId } };
  if (Array.isArray(page?.linkedNpcIds) && page.linkedNpcIds.length) {
    data.flags[FLAG_SCOPE].linkedNpcIds = page.linkedNpcIds;
  }
  return data;
}

// Legacy Foundry merges could leave automatically named, empty pages behind.
// Only discard empty default-name text placeholders with no custom metadata,
// not an untagged GM page containing actual text, media, flags or permissions.
function isEmptyLegacyJournalPlaceholder(page) {
  if (!/^Page [1-9]\d*$/.test(page?.name ?? "") || (page.type ?? "text") !== "text") return false;
  if (page.src || page.video || page.image || page.system && Object.keys(page.system).length) return false;
  if (Object.keys(page.flags ?? {}).length || Object.keys(page.ownership ?? {}).some(key => key !== "default")) return false;
  if (typeof page.ownership?.default === "number" && page.ownership.default > 0) return false;
  if (typeof page.text === "string") return !page.text.trim();
  return !String(page.text?.content ?? "").trim() && !String(page.text?.markdown ?? "").trim();
}

function mergeForeignJournalPages(existing, pageData, sourceId) {
  const live = existing?.pages?.contents ?? (Array.isArray(existing?.pages) ? existing.pages : []);
  const incoming = new Set(pageData.map((page) => page.name));
  const foreign = [];
  for (const page of live) {
    const flags = page?.flags?.[FLAG_SCOPE] ?? {};
    if (sourceId && flags.source === sourceId) continue;
    if (incoming.has(page?.name)) continue;
    if (flags.pageKey) continue;
    if (isEmptyLegacyJournalPlaceholder(page)) continue;
    foreign.push({
      name: page.name,
      type: page.type ?? "text",
      ...(page.text ? { text: page.text } : {}),
      ...(page.src ? { src: page.src } : {}),
    });
  }
  return [...pageData, ...foreign];
}

function expandJournalPages(pages) {
  const out = [];
  for (const page of pages ?? []) {
    if (page?.gmOnly || page?.type === "image" || page?.type === "pdf") {
      out.push(page);
      continue;
    }
    const raw = typeof page?.text === "string" ? page.text : page?.text?.content ?? "";
    const format = page?.format === "markdown" || page?.text?.format === 2 ? "markdown"
      : page?.format === "html" || page?.text?.format === 1 ? "html" : journalContentFormat(raw);
    const source = sourceNeedsJournalGmSplit(raw) && format === "markdown"
      ? buildFoundryJournalText(raw, "markdown", page?.name).content
      : raw;
    const split = splitGmHtml(source);
    if (!split.gm) {
      out.push(page);
      continue;
    }
    if (split.player) {
      out.push({
        ...page,
        text: split.player,
        format: format === "markdown" ? "html" : page?.format,
        gmOnly: false,
      });
    }
    out.push({ ...page, name: `${page?.name || "Text"} (GM)`, text: split.gm, format: "html", gmOnly: true });
  }
  return out;
}

function journalContentFormat(content) {
  return /<\/?[a-z][^>]*>/i.test(typeof content === "string" ? content : "") ? "html" : "markdown";
}

function journalPageContentKey(page) {
  // AMBA's journalHtml field can contain authored Markdown from native content nodes.
  const raw = typeof page?.text === "string" ? page.text : page?.text?.content ?? "";
  return JSON.stringify([
    page?.type ?? "text", page?.name ?? "", page?.src ?? "",
    raw, page?.format ?? page?.text?.format ?? "html",
  ]);
}

/** Tokens for one area sit in a ring around that area's map note. */
export function clusterAroundPin(pin, slot, scene) {
  const width = scene?.width ?? DEFAULT_SCENE.columns * DEFAULT_SCENE.cellSize;
  const height = scene?.height ?? DEFAULT_SCENE.rows * DEFAULT_SCENE.cellSize;
  const cell = scene?.grid?.size ?? DEFAULT_SCENE.cellSize;
  const cx = (pin?.placement?.x ?? 0.5) * width;
  const cy = (pin?.placement?.y ?? 0.5) * height;
  const ring = Math.floor(slot / 6);
  const angle = (slot % 6) * (Math.PI / 3) - Math.PI / 2;
  const radius = cell * (0.85 + ring);
  return {
    x: Math.round(cx + Math.cos(angle) * radius),
    y: Math.round(cy + Math.sin(angle) * radius),
  };
}

/** Pin for this creature or trap. A lone pin on the scene gathers everyone. */
export function pinForCandidate(pins, candidate) {
  const containerId = candidate?.provenance?.containerId;
  const match = (pins ?? []).find((pin) => pin.ambaId && pin.ambaId === containerId);
  if (match) return match;
  return pins?.length === 1 ? pins[0] : null;
}

/** Spread copies around an anchor so they don't stack. Normalized pins are 0-1 of the scene. */
export function tokenAnchorPosition(index, scene, pins = []) {
  const width = scene?.width ?? DEFAULT_SCENE.columns * DEFAULT_SCENE.cellSize;
  const height = scene?.height ?? DEFAULT_SCENE.rows * DEFAULT_SCENE.cellSize;
  const cell = scene?.grid?.size ?? DEFAULT_SCENE.cellSize;
  const pin = pins.length ? pins[Math.min(index, pins.length - 1)] : null;
  const cx = pin?.placement ? pin.placement.x * width : width / 2;
  const cy = pin?.placement ? pin.placement.y * height : height / 2;
  if (pins.length && index < pins.length) return { x: Math.round(cx), y: Math.round(cy) };
  const slot = pins.length ? index - pins.length : index;
  const angle = (slot % 8) * (Math.PI / 4);
  const radius = cell * (1 + Math.floor(slot / 8));
  return { x: Math.round(cx + Math.cos(angle) * radius), y: Math.round(cy + Math.sin(angle) * radius) };
}

/** Canvas point back to 0-1 of the map image (inverse of sceneCanvasPoint). */
export function sceneNormalizedPoint(scene, x, y) {
  const d = scene?.dimensions;
  if (d && d.sceneWidth > 0 && d.sceneHeight > 0) {
    return { x: (x - (d.sceneX ?? 0)) / d.sceneWidth, y: (y - (d.sceneY ?? 0)) / d.sceneHeight };
  }
  const width = scene?.width ?? DEFAULT_SCENE.columns * DEFAULT_SCENE.cellSize;
  const height = scene?.height ?? DEFAULT_SCENE.rows * DEFAULT_SCENE.cellSize;
  return { x: x / width, y: y / height };
}

/**
 * Top-left of the slot-th token around an encounter pin. Slots ring the pin one grid
 * square out (8 per ring) so the Note stays visible in the middle.
 */
export function clusterTokenPosition(scene, anchor, slot, size = 1) {
  const cell = scene?.grid?.size ?? DEFAULT_SCENE.cellSize;
  const center = sceneCanvasPoint(scene, anchor.x, anchor.y);
  const angle = (slot % 8) * (Math.PI / 4);
  const radius = cell * (1 + Math.floor(slot / 8));
  const half = (cell * size) / 2;
  return {
    x: Math.round(center.x + Math.cos(angle) * radius - half),
    y: Math.round(center.y + Math.sin(angle) * radius - half),
  };
}

/**
 * Where copy N of a creature goes. Precedence: an explicit env hook (tests/macros), the
 * saved Foundry position gathered from a previous table (center, 0-1 of the map image),
 * then its own encounter pin; center only when unanchored placement is allowed.
 */
export function resolveTokenPosition(candidate, copy, scene, env = {}, clusterSlots = new Map(), size = 1) {
  const hooked = env.tokenPosition?.(candidate, copy, 0, scene);
  if (hooked) return hooked;
  const saved = candidate?.savedPositions?.[String(copy)];
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const cell = scene?.grid?.size ?? DEFAULT_SCENE.cellSize;
    const center = sceneCanvasPoint(scene, saved.x, saved.y);
    const half = (cell * size) / 2;
    return {
      x: Math.round(center.x - half),
      y: Math.round(center.y - half),
      ...(Number.isFinite(saved.elevation) ? { elevation: saved.elevation } : {}),
      ...(Number.isFinite(saved.rotation) ? { rotation: saved.rotation } : {}),
    };
  }
  const anchor = candidate?.tokenAnchor;
  const hasAnchor = anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y);
  if (!hasAnchor && candidate?.allowUnanchoredTokens === false) return null;
  // Pinless maps still need usable tokens. Center them only when the manifest permits it.
  const fallbackAnchor = { x: 0.5, y: 0.5, containerId: candidate?.provenance?.containerId ?? candidate?.ambaId ?? "scene" };
  const placementAnchor = hasAnchor ? anchor : fallbackAnchor;
  const slot = clusterSlots.get(placementAnchor.containerId) ?? 0;
  clusterSlots.set(placementAnchor.containerId, slot + 1);
  return clusterTokenPosition(scene, placementAnchor, slot, size);
}

const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const SVG_CANVAS_MAX = 8192;

/** Scene backgrounds need a bitmap. Read the SVG's own pixel box, then cap the canvas. */
export function svgRasterSize(markup) {
  const head = String(markup ?? "").slice(0, 8000);
  const attr = (name) => {
    const match = new RegExp(`<svg\\b[^>]*\\b${name}=["']([\\d.]+)`, "i").exec(head);
    return match ? Number(match[1]) : 0;
  };
  let width = attr("width");
  let height = attr("height");
  if (!(width > 0 && height > 0)) {
    const box = /viewBox=["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(head);
    if (box) {
      width = Number(box[1]);
      height = Number(box[2]);
    }
  }
  if (!(width > 0 && height > 0)) {
    width = 2048;
    height = 2048;
  }
  const scale = Math.min(1, SVG_CANVAS_MAX / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: scale < 1,
  };
}

function svgWithPixelSize(markup, width, height) {
  return String(markup).replace(/<svg\b([^>]*)>/i, (_match, attrs) => {
    const cleaned = String(attrs).replace(/\s(?:width|height)=["'][^"']*["']/gi, "");
    return `<svg${cleaned} width="${width}" height="${height}">`;
  });
}

/** Foundry scene textures do not accept SVG. Draw the map to PNG at its viewBox size. */
export async function rasterizeSvgBytes(buf) {
  const markup = new TextDecoder().decode(buf);
  const size = svgRasterSize(markup);
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof document === "undefined") {
    throw new Error("SVG maps need the Foundry browser to become a scene image");
  }
  const blob = new Blob([svgWithPixelSize(markup, size.width, size.height)], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("SVG could not be drawn"));
      el.src = url;
    });
    const png = await canvasEncode(image, size.width, size.height, "image/png");
    if (!png || png.size === 0) throw new Error("SVG could not be encoded as PNG");
    return { bytes: await png.arrayBuffer(), type: "image/png", width: size.width, height: size.height, scaled: size.scaled };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function looksLikeSvg(buf, remote) {
  if (typeof remote === "string" && /\.svg(?:$|\?)/i.test(remote)) return true;
  const head = new TextDecoder().decode(buf.slice(0, 240)).trimStart().toLowerCase();
  return head.startsWith("<svg") || head.includes("<svg");
}
/** Foundry proxies often reject bodies around 10-30 MB. Stay under that before FilePicker.upload. */
const UPLOAD_BYTE_BUDGET = 8 * 1024 * 1024;

function uploadFailureMessage(kind, remote, uploaded, bytes) {
  const label = kind === "item" ? "Item image" : "Map upload";
  const detail = uploaded?.message ? String(uploaded.message) : "Foundry rejected the upload";
  const mb = bytes > 1024 * 1024 ? `, ${(bytes / (1024 * 1024)).toFixed(1)} MB` : "";
  return `${label} failed (${detail}${mb}): ${remote}`;
}

async function canvasEncode(source, width, height, type, quality) {
  const canvas = typeof OffscreenCanvas === "function"
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement("canvas"), { width, height });
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, width, height);
  if (typeof canvas.convertToBlob === "function") return canvas.convertToBlob({ type, quality });
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

// Never rasterize an animation to a single frame. Inspect PNG acTL and WebP VP8X flags.
function animatedRaster(buf, type) {
  if (type === "image/gif") return true;
  const bytes = new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i) => String.fromCharCode(...bytes.subarray(i, i + 4));
  if (type === "image/png") {
    for (let i = 8; i + 12 <= bytes.length;) {
      const n = view.getUint32(i);
      if (n > bytes.length - i - 12) break;
      if (tag(i + 4) === "acTL") return true;
      i += 12 + n;
    }
  }
  if (type === "image/webp") {
    for (let i = 12; i + 8 <= bytes.length;) {
      const n = view.getUint32(i + 4, true);
      if (n > bytes.length - i - 8) break;
      if (tag(i) === "ANIM" || tag(i) === "ANMF" || (tag(i) === "VP8X" && n && (bytes[i + 8] & 2))) return true;
      i += 8 + n + (n % 2);
    }
  }
  return false;
}

/** Compress without flattening alpha. Maps retain their exact dimensions to avoid shifting calibrated grids. */
export async function fitUploadBytes(buf, type, { preserveDimensions = false } = {}) {
  if (!(buf?.byteLength > UPLOAD_BYTE_BUDGET)) return { bytes: buf, type };
  const fallback = { bytes: buf, type, oversized: true };
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(type) || animatedRaster(buf, type)) return fallback;
  if (typeof createImageBitmap !== "function") return fallback;
  if (typeof OffscreenCanvas !== "function" && typeof document === "undefined") return fallback;
  let bitmap;
  try {
    bitmap = await createImageBitmap(new Blob([buf], { type }));
    // JPEG is opaque; every other supported raster uses an alpha-capable encoder.
    const target = type === "image/jpeg" ? "image/jpeg" : "image/webp";
    let scale = preserveDimensions ? 1 : Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height));
    for (const quality of [0.9, 0.82, 0.7, 0.58]) {
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const blob = await canvasEncode(bitmap, width, height, target, quality);
      // Some browsers fall back to PNG. Accept only an actual alpha-capable result when needed.
      if (blob && blob.size > 0 && blob.size <= UPLOAD_BYTE_BUDGET &&
          (blob.type === target || blob.type === "image/png")) {
        return { bytes: await blob.arrayBuffer(), type: blob.type, shrunk: true, width, height };
      }
      if (!preserveDimensions) scale *= 0.7;
    }
  } catch {
    return fallback;
  } finally {
    bitmap?.close?.();
  }
  return fallback;
}

function usableLocalImage(src) {
  return typeof src === "string" && src.length > 0 && !/^https?:/i.test(src) && /\.[a-z0-9]+$/i.test(src);
}

/** Sidebar portraits. A blank or built-in silhouette means the creature art never landed. */
function isDefaultPortrait(src) {
  if (typeof src !== "string" || !src.trim()) return true;
  return /(?:^|\/)(?:mystery-man|npc|hazard)\.svg$/i.test(src.split("?")[0]);
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function measureImageBlob(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      if (size.width > 0 && size.height > 0) return size;
    } catch {
      // Fall through to an Image element.
    }
  }
  return new Promise((resolve) => {
    if (typeof Image === "undefined" || typeof URL === "undefined") {
      resolve(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      resolve(img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      resolve(null);
      URL.revokeObjectURL(url);
    };
    img.src = url;
  });
}

/** v14 keeps the map on the scene's initial Level. Older worlds still use Scene.background. */
export function initialLevelDocument(scene) {
  const levels = scene?.levels;
  const rawId = scene?.initialLevel;
  const id = typeof rawId === "string" ? rawId : rawId?.id;
  const list = Array.isArray(levels?.contents) ? levels.contents : Array.isArray(levels) ? levels : [];
  if (id && typeof levels?.get === "function") {
    const found = levels.get(id);
    if (found) return found;
  }
  if (id) {
    const found = list.find((level) => level?.id === id || level?._id === id);
    if (found) return found;
  }
  return list[0];
}

export function sceneMapSrc(scene) {
  const fromLevel = initialLevelDocument(scene)?.background?.src;
  if (typeof fromLevel === "string" && fromLevel) return fromLevel;
  return typeof scene?.background?.src === "string" ? scene.background.src : "";
}

/** One world-data path segment. Drops traversal, slashes, and other folder metacharacters. */
export function safeDataSegment(value, fallback) {
  const cleaned = String(value ?? "").replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 64);
  return cleaned || fallback;
}

/** Download maps into worlds/<world>/amba/<moduleId>/maps/. Returns a Map of candidate id  local path. */
/** Unpinned image and handout journals: stage the picture into the world so the page has a local file. */
function journalImageCandidate(candidate) {
  return candidate?.foundryDocument === "JournalEntry" && (candidate.kind === "image" || candidate.kind === "handout") &&
    (candidate.media?.role === "journal-image" || candidate.media?.role === "handout");
}

export async function stagePublishAssets(job, env) {
  const staged = new Map();
  const warnings = [];
  staged.warnings = warnings;
  const manifest = job?.manifest;
  const worldId = safeDataSegment(env.game?.world?.id, "world");
  const moduleId = safeDataSegment(manifest?.source?.moduleId, "module");
  const dirFor = (candidate) => {
    const folder = candidate.kind === "item" ? "items" : candidate.kind === "map" ? "maps" : journalImageCandidate(candidate) ? "images" : "tokens";
    return `worlds/${worldId}/amba/${moduleId}/${folder}`;
  };
  const FilePicker = foundryFilePicker(env);
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const measure = env.measureImage ?? measureImageBlob;
  const encounterOnly = manifest?.source?.scope?.kind === "encounter";
  const assets = (manifest?.candidates ?? []).filter(
    (candidate) =>
      ACTIVE(candidate) &&
      candidate.media?.url &&
      ((candidate.kind === "map" && !encounterOnly) || candidate.kind === "item" || candidate.kind === "creature" || (["hazard", "loot", "narrative-npc"].includes(candidate.kind) && candidate.media.role === "token") || journalImageCandidate(candidate))
  );
  const existingSrc = sceneMapSrc(contents(env.game?.scenes)[0]);
  for (const candidate of assets) {
    if (candidate.kind === "map" && candidate.media?.skipMedia && !env.replaceSceneBackground && !manifest?.replaceSceneBackground) {
      console.info(`amba-bridge | skipping unchanged map ${candidate.ambaId ?? candidate.id}`);
      staged.skipped ??= [];
      staged.skipped.push({ candidateId: candidate.id, reason: "unchanged-since-baseline" });
      continue;
    }
    const remote = absoluteAssetUrl(env.baseUrl, candidate.media.url);
    if (!remote) continue;
    try {
      const response = await fetchPublishAsset(remote, candidate, env, fetchImpl);
      if (!response.ok) {
        const label = candidate.kind === "creature" ? "Creature art" : candidate.kind === "hazard" ? "Hazard art" : candidate.kind === "loot" ? "Loot art" : candidate.kind === "narrative-npc" ? "NPC portrait" : candidate.kind === "item" ? "Item image" : journalImageCandidate(candidate) ? "Journal image" : "Map";
        warnings.push({ candidateId: candidate.id, message: `${label} was not copied (${response.status}): ${remote}` });
        continue;
      }
      let fetchedType = (response.headers.get("Content-Type") || "image/png").split(";")[0].trim().toLowerCase();
      let raw = await response.arrayBuffer();
      if (fetchedType === "image/svg+xml" || (!EXT[fetchedType] && looksLikeSvg(raw, remote))) {
        const raster = typeof env.rasterizeSvg === "function" ? await env.rasterizeSvg(raw) : await rasterizeSvgBytes(raw);
        raw = raster?.bytes ?? raw;
        fetchedType = raster?.type || "image/png";
        if (raster?.width && raster?.height) {
          candidate.media.width = raster.width;
          candidate.media.height = raster.height;
        }
        if (raster?.scaled) {
          warnings.push({ candidateId: candidate.id, message: `SVG map was scaled to ${SVG_CANVAS_MAX}px on the long edge before upload: ${remote}` });
        }
      }
      if (!EXT[fetchedType]) throw new Error(`Unsupported image response (${fetchedType})`);
      const fit = typeof env.fitUpload === "function" ? await env.fitUpload(raw, fetchedType) : await fitUploadBytes(raw, fetchedType, { preserveDimensions: candidate.kind === "map" });
      const buf = fit?.bytes ?? raw;
      const type = fit?.type || fetchedType;
      if (fit?.oversized && candidate.kind === "map") {
        warnings.push({ candidateId: candidate.id, message: `Map exceeds the upload budget without safe same-size compression; attempting the original without flattening or resizing: ${remote}` });
      }
      if (fit?.shrunk) {
        console.info(`amba-bridge | ${candidate.kind} image reduced from ${(raw.byteLength / (1024 * 1024)).toFixed(1)} MB to ${(buf.byteLength / (1024 * 1024)).toFixed(1)} MB before upload`);
      }
      const ext = EXT[type] ?? "png";
      const imageHash = await sha256Hex(buf);
      const name = `${candidate.ambaId ?? candidate.id}-${imageHash.slice(0, 8)}.${ext}`;
      const dir = dirFor(candidate);
      const expected = `${dir}/${name}`;
      if (existingSrc.endsWith(expected) || existingSrc.endsWith(name)) {
        staged.set(candidate.id, existingSrc);
        candidate.media.imageHash = imageHash;
      } else if (typeof FilePicker?.upload === "function" || typeof FilePicker?.browse === "function") {
        await ensureDir(FilePicker, dir);
        const already = await existingDataFile(FilePicker, dir, name);
        if (already) {
          staged.set(candidate.id, already);
          candidate.media.imageHash = imageHash;
          const size = await measure(new Blob([buf], { type }));
          if (size?.width && size?.height) {
            candidate.media.width = size.width;
            candidate.media.height = size.height;
          }
          continue;
        }
        const file = new File([buf], name, { type: EXT[type] ? type : "image/png" });
        const uploaded = await uploadToData(FilePicker, dir, file, env.game);
        const path = typeof uploaded?.path === "string" ? uploaded.path : "";
        if (!uploaded || uploaded.status === "error" || !usableLocalImage(path)) {
          warnings.push({ candidateId: candidate.id, message: ["creature", "hazard", "loot"].includes(candidate.kind) ? `${candidate.kind === "creature" ? "Creature" : candidate.kind === "hazard" ? "Hazard" : "Loot"} art was not copied: ${uploaded?.message ?? "upload failed"}` : uploadFailureMessage(candidate.kind, remote, uploaded, buf.byteLength) });
          continue;
        }
        staged.set(candidate.id, path);
        candidate.media.imageHash = imageHash;
      } else {
        const label = candidate.kind === "creature" ? "Creature art" : candidate.kind === "hazard" ? "Hazard art" : candidate.kind === "loot" ? "Loot art" : candidate.kind === "item" ? "Item image" : journalImageCandidate(candidate) ? "Journal image" : "Map";
        warnings.push({ candidateId: candidate.id, message: `${label} was not copied (no FilePicker): ${remote}` });
        continue;
      }
      const size = await measure(new Blob([buf], { type }));
      if (size?.width && size?.height) {
        candidate.media.width = size.width;
        candidate.media.height = size.height;
      }
    } catch (err) {
      const label = candidate.kind === "creature" ? "Creature art" : candidate.kind === "hazard" ? "Hazard art" : candidate.kind === "loot" ? "Loot art" : candidate.kind === "item" ? "Item image" : journalImageCandidate(candidate) ? "Journal image" : "Map";
      warnings.push({ candidateId: candidate.id, message: `${label} was not copied (${err instanceof Error ? err.message : err}): ${remote}` });
    }
  }
  await stageJournalPageImages(manifest, env, { staged, warnings, worldId, moduleId, fetchImpl, FilePicker, measure });
  return staged;
}

/** Copy pictures embedded in journal pages into the world. Keyed by the original src. */
async function stageJournalPageImages(manifest, env, { staged, warnings, worldId, moduleId, fetchImpl, FilePicker, measure }) {
  const journalImages = new Map();
  staged.journalImages = journalImages;
  const pages = [];
  for (const candidate of manifest?.candidates ?? []) {
    if (!ACTIVE(candidate)) continue;
    if (Array.isArray(candidate.journalPages)) pages.push(...candidate.journalPages);
    if (typeof candidate.journalHtml === "string") pages.push({ type: "text", text: candidate.journalHtml });
    // #441: art embedded in a roster NPC's public notes is copied into the world too.
    if (candidate.kind === "narrative-npc" && typeof candidate.npcNotes?.description === "string") {
      pages.push({ type: "text", text: candidate.npcNotes.description });
    }
  }
  const dir = `worlds/${worldId}/amba/${moduleId}/journal`;
  for (const src of collectJournalImageSources(pages)) {
    const remote = absoluteAssetUrl(env.baseUrl, src);
    if (!remote) continue;
    try {
      const response = await fetchPublishAsset(remote, { media: { url: src } }, env, fetchImpl);
      if (!response.ok) {
        warnings.push({ candidateId: "journal", message: `Journal image was not copied (${response.status}): ${remote}` });
        continue;
      }
      let fetchedType = (response.headers.get("Content-Type") || "image/png").split(";")[0].trim().toLowerCase();
      let raw = await response.arrayBuffer();
      if (fetchedType === "image/svg+xml" || (!EXT[fetchedType] && looksLikeSvg(raw, remote))) {
        const raster = typeof env.rasterizeSvg === "function" ? await env.rasterizeSvg(raw) : await rasterizeSvgBytes(raw);
        raw = raster?.bytes ?? raw;
        fetchedType = raster?.type || "image/png";
      }
      if (!EXT[fetchedType]) throw new Error(`Unsupported image response (${fetchedType})`);
      const fit = typeof env.fitUpload === "function" ? await env.fitUpload(raw, fetchedType) : await fitUploadBytes(raw, fetchedType);
      const buf = fit?.bytes ?? raw;
      const type = fit?.type || fetchedType;
      const ext = EXT[type] ?? "png";
      const imageHash = await sha256Hex(buf);
      const name = `${imageHash.slice(0, 12)}.${ext}`;
      const expected = `${dir}/${name}`;
      if (typeof FilePicker?.upload !== "function" && typeof FilePicker?.browse !== "function") {
        warnings.push({ candidateId: "journal", message: `Journal image was not copied (no FilePicker): ${remote}` });
        continue;
      }
      await ensureDir(FilePicker, dir);
      const already = await existingDataFile(FilePicker, dir, name);
      if (already) {
        journalImages.set(src, already);
        await measure(new Blob([buf], { type }));
        continue;
      }
      const file = new File([buf], name, { type: EXT[type] ? type : "image/png" });
      const uploaded = await uploadToData(FilePicker, dir, file, env.game);
      const path = typeof uploaded?.path === "string" ? uploaded.path : "";
      if (!uploaded || uploaded.status === "error" || !usableLocalImage(path)) {
        warnings.push({ candidateId: "journal", message: `Journal image was not copied: ${uploaded?.message ?? "upload failed"} (${remote})` });
        continue;
      }
      journalImages.set(src, path || expected);
      await measure(new Blob([buf], { type }));
    } catch (err) {
      warnings.push({ candidateId: "journal", message: `Journal image was not copied (${err instanceof Error ? err.message : err}): ${remote}` });
    }
  }
}

function localizeJournalPage(page, lookup) {
  if (!page || typeof lookup !== "function") return page;
  const next = { ...page };
  if (next.type === "image" && typeof next.src === "string") {
    const local = lookup(next.src.trim());
    if (typeof local === "string" && local) next.src = local;
  }
  if (typeof next.text === "string") next.text = rewriteJournalImageRefs(next.text, lookup);
  return next;
}
export function tokenLabelsFor(candidates) {
  const creatures = candidates.filter((c) => c.foundryDocument === "Actor" && c.kind !== "pc-placeholder" && c.kind !== "narrative-npc" && c.kind !== "loot");
  const bases = labelBasesForNames(creatures.map((c) => c.title));
  return new Map(creatures.map((c, i) => [c.id, { base: bases[i], color: TOKEN_COLORS[i % TOKEN_COLORS.length] }]));
}

export function manifestUsesWgui(candidates) {
  return candidates.some((c) => c.pcSource === "wgui" || c.provenance?.wguiPcId);
}

/** AMBA placeholder PC tokens only when neither the manifest nor the world shows WGUI characters. */
export function pcPlaceholdersAllowed(manifest, env = {}) {
  if (!env.importPcTokens) return false;
  if (manifestUsesWgui(manifest?.candidates ?? [])) return false;
  return !worldHasWguiCharacters(env.game);
}

export function pcTokenPosition(index, cellSize = DEFAULT_SCENE.cellSize) {
  return { x: (2 + index) * cellSize, y: cellSize };
}

async function uploadDataFile(env, subdir, name, bytes, type) {
  const FilePicker = foundryFilePicker(env);
  if (typeof File === "undefined" || (typeof FilePicker?.upload !== "function" && typeof FilePicker?.browse !== "function")) return null;
  const worldId = safeDataSegment(env.game?.world?.id, "world");
  const moduleId = safeDataSegment(env.moduleId ?? env.game?.world?.id, "module");
  const dir = `worlds/${worldId}/amba/${moduleId}/${safeDataSegment(subdir, "files")}`;
  await ensureDir(FilePicker, dir);
  const already = await existingDataFile(FilePicker, dir, name);
  if (already) return already;
  const file = new File([bytes], name, { type });
  const uploaded = await uploadToData(FilePicker, dir, file, env.game);
  const path = typeof uploaded?.path === "string" ? uploaded.path : "";
  if (!uploaded || uploaded.status === "error" || !path || /^https?:/i.test(path)) return null;
  return path;
}

export function defaultTokenPosition(index, cellSize = DEFAULT_SCENE.cellSize) {
  const columns = 6;
  return { x: cellSize * (1 + (index % columns)), y: cellSize * (1 + Math.floor(index / columns)) };
}

/**
 * Fields safe to write onto a scene that already exists.
 * Geometry stays as the GM left it unless replaceSceneSettings is enabled with
 * real image dimensions. Background replacement is applied to the initial Level.
 * An encounter publish never touches dimensions, grid, or the background.
 */
export function existingScenePatch(sceneCandidate, options = {}) {
  if (options.scopeKind === "encounter") return {};
  const update = {};
  // Only pre-Level worlds may use the legacy Scene background field.
  if (options.legacyBackground === true && options.replaceSceneBackground === true && options.background) {
    update["background.src"] = options.background;
  }
  if (!options.replaceSceneSettings) return update;
  const size = explicitSceneSize(sceneCandidate);
  if (!size) return update;
  const data = sceneCreatePayload(sceneCandidate, options.background);
  update.width = size.width;
  update.height = size.height;
  if (data.grid?.size) update["grid.size"] = data.grid.size;
  if (data.grid?.distance) {
    update["grid.distance"] = data.grid.distance;
    update["grid.units"] = data.grid.units;
  }
  return update;
}

async function upsertScenes(manifest, env, results) {
  const maps = manifest.candidates.filter(
    (c) => ACTIVE(c) && c.foundryDocument === "Scene" && (c.kind === "map" || c.kind === "map-reference")
  );
  const scoped = { ...env, scopeKind: env.scopeKind ?? manifest.source?.scope?.kind };
  const byId = new Map();
  for (const map of maps) {
    const scene = await upsertScene(map, scoped, results, manifest);
    if (scene) byId.set(map.sceneId ?? map.ambaId, scene);
  }
  return byId;
}

/**
 * The scene for this container, even when an earlier publish used a different map
 * image (a bare picture listed above the map that actually has the pins). Matching
 * only the map artifact id creates a second scene and leaves the notes off the one
 * the GM already has open.
 */
export function findPublishedScene(scenes, sceneCandidate) {
  const exact = findDocumentByUpsertKey(scenes, sceneCandidate);
  if (exact) return exact;
  // A shortcut copy of a map must not take over the container's other scene.
  if (sceneCandidate?.reuseContainerScene === false) return undefined;
  const containerId = sceneCandidate?.provenance?.containerId;
  if (!containerId) return undefined;
  return scenes.find((scene) => {
    const flags = scene?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === "map" && flags.containerId === containerId;
  });
}

async function upsertScene(sceneCandidate, env, results, manifest) {
  const { game, Scene, baseUrl } = env;
  const existingScenes = contents(game?.scenes);
  const existing = findPublishedScene(existingScenes, sceneCandidate);
  const onlyExisting = sceneCandidate.referenceOnly === true || env.scopeKind === "encounter";
  const staged = onlyExisting ? undefined : env.stagedPathFor?.(sceneCandidate.id);
  const background = usableLocalImage(staged) ? staged : undefined;
  if (!onlyExisting && !background && sceneCandidate.media?.url) {
    const remote = absoluteAssetUrl(baseUrl, sceneCandidate.media.url);
    const own = (env.mapWarnings ?? []).filter((row) => row?.candidateId === sceneCandidate.id);
    const messages = own.length
      ? own.map((row) => row.message)
      : [`Map background was not copied into the world: ${remote}`];
    for (const message of messages) {
      results.errors.push({ candidateId: sceneCandidate.id, message });
    }
  }
  // Read-only scene bindings must not create folders or migrate scene flags.
  const scenePath = sceneSidebarPath(sceneCandidate);
  let sceneFolderId;
  if (!onlyExisting && manifest && scenePath.length) {
    const folder = await folderForPath(env, "Scene", manifest, scenePath);
    sceneFolderId = folder?.id;
  }
  if (existing) {
    const update = onlyExisting
      ? {}
      : existingScenePatch(sceneCandidate, {
          background,
          scopeKind: env.scopeKind,
          replaceSceneBackground: env.replaceSceneBackground === true,
          legacyBackground: !existing.levels && Number(game?.release?.generation ?? 0) < 14,
          replaceSceneSettings: env.replaceSceneSettings === true,
        });

    if (!onlyExisting) Object.assign(update, existingGridPatch(existing, sceneCandidate, { overwriteFoundry: env.overwriteFoundry === true }));
    if (sceneFolderId) update.folder = sceneFolderId;
    const previousArtifact = existing.flags?.[FLAG_SCOPE]?.artifactId;
    if (!onlyExisting && previousArtifact && previousArtifact !== sceneCandidate.provenance?.artifactId) {
      update.flags = {
        ...(existing.flags ?? {}),
        [FLAG_SCOPE]: { ...(existing.flags?.[FLAG_SCOPE] ?? {}), ...(sceneCandidate.provenance ?? {}), ambaId: sceneCandidate.ambaId },
      };
    }
    if (!onlyExisting && sceneCandidate.credit && JSON.stringify(existing.flags?.[FLAG_SCOPE]?.credit ?? null) !== JSON.stringify(sceneCandidate.credit)) {
      if (update.flags) update.flags[FLAG_SCOPE] = { ...update.flags[FLAG_SCOPE], credit: sceneCandidate.credit };
      else update[`flags.${FLAG_SCOPE}.credit`] = sceneCandidate.credit;
    }
    if (Object.keys(update).length && typeof existing.update === "function") await existing.update(update);
    if (!onlyExisting) await upsertMapCreditJournal(sceneCandidate, env, results, manifest);
    let levelUpdated = false;
    if (!onlyExisting && env.replaceSceneBackground === true && background && !update["background.src"]) {
      const level = initialLevelDocument(existing);
      if (level && typeof level.update === "function") {
        await level.update({ "background.src": background });
        levelUpdated = true;
      } else if ((level?.id || level?._id) && typeof existing.updateEmbeddedDocuments === "function") {
        await existing.updateEmbeddedDocuments("Level", [{ _id: level.id ?? level._id, "background.src": background }]);
        levelUpdated = true;
      } else {
        results.errors.push({ candidateId: sceneCandidate.id, message: "Cannot replace background: the initial Level is not writable. Existing map left intact." });
      }
    }
    results.scenes.push({
      id: existing.id,
      candidateId: sceneCandidate.id,
      action: Object.keys(update).length || levelUpdated ? "updated" : "reused",
    });
    return existing;
  }
  if (onlyExisting) {
    results.errors.push({
      candidateId: sceneCandidate.id,
      message: `Existing Foundry scene for AMBA map ${sceneCandidate.ambaId} was not found. Publish or link the map first; encounter-only publishing will not create a replacement scene.`,
    });
    return null;
  }
  const data = withFlags(sceneCreatePayload(sceneCandidate, background), sceneCandidate, sceneCandidate.credit ? { credit: sceneCandidate.credit } : {});
  if (data.grid && data.grid.type == null) {
    const square = foundryConst().GRID_TYPES?.SQUARE;
    if (square != null) data.grid.type = square;
  }
  if (sceneFolderId) data.folder = sceneFolderId;
  const scene = await Scene.create(data);
  if (sceneFolderId && actorFolderId(scene) !== sceneFolderId && typeof scene.update === "function") {
    await scene.update({ folder: sceneFolderId });
  }
  if (background) {
    const level = initialLevelDocument(scene) ?? scene.levels?.get?.("defaultLevel0000");
    if (level && !level.background?.src && typeof level.update === "function") {
      await level.update({ "background.src": background });
    }
    if (typeof scene.createThumbnail === "function") {
      try {
        const thumb = await scene.createThumbnail();
        if (thumb?.thumb) await scene.update({ thumb: thumb.thumb });
      } catch (err) {
        console.warn("amba-bridge | scene thumbnail", err?.message ?? err);
      }
    }
  }
  results.scenes.push({ id: scene.id, candidateId: sceneCandidate.id, action: "created" });
  await upsertMapCreditJournal(sceneCandidate, env, results, manifest);
  return scene;
}

/** Readable attribution text for a map credit. */
export function mapCreditHtml(credit) {
  if (!credit?.text) return "";
  const escape = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const rows = [`<p>${escape(credit.text)}</p>`];
  if (credit.generator) rows.push(`<p>Generator: ${escape(credit.generator)}</p>`);
  if (credit.seed != null && credit.seed !== "") rows.push(`<p>Seed: ${escape(credit.seed)}</p>`);
  return rows.join("");
}

/**
 * GM-only "Map credit" journal for a map that carries attribution (Watabou). Flags on the
 * scene stay the source of truth; this is the readable copy. One journal per map, keyed
 * {mapId}:credit. Pages the GM added are kept.
 */
async function upsertMapCreditJournal(sceneCandidate, env, results, manifest) {
  const html = mapCreditHtml(sceneCandidate?.credit);
  if (!html || typeof env.JournalEntry?.create !== "function") return null;
  const mapId = sceneCandidate.provenance?.artifactId ?? sceneCandidate.ambaId;
  const key = `${mapId}:credit`;
  const creditCandidate = {
    ...sceneCandidate,
    id: `${sceneCandidate.id}:credit`,
    ambaId: key,
    title: `${sceneCandidate.title || "Map"} (Map credit)`,
    provenance: { ...(sceneCandidate.provenance ?? {}), kind: "map-credit", artifactId: key, sourceObjectId: key },
  };
  try {
    const existing = contents(env.game?.journal).find((entry) => {
      const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
      return flags.kind === "map-credit" && (flags.ambaId === key || flags.sourceObjectId === key);
    });
    const page = { name: "Map credit", type: "text", text: html, format: "html", sourceId: key };
    const pageData = mergeForeignJournalPages(existing, [await stampJournalPage(page, creditCandidate, env)].filter(Boolean), key);
    const scenePath = sceneSidebarPath(sceneCandidate);
    const folderId = manifest && scenePath.length ? (await folderForPath(env, "JournalEntry", manifest, scenePath))?.id : undefined;
    if (existing) {
      if (typeof existing.update === "function" && Object.keys(journalParentPages(existing, pageData)).length) await existing.update(journalParentPages(existing, pageData));
      await writeJournalPages(existing, pageData);
      results.journals.push({ id: existing.id, candidateId: creditCandidate.id, action: "updated" });
      return existing;
    }
    const entry = await env.JournalEntry.create(
      withFlags({ name: creditCandidate.title, pages: pageData, ownership: { default: 0 }, ...(folderId ? { folder: folderId } : {}) }, creditCandidate)
    );
    await writeJournalPages(entry, pageData);
    results.journals.push({ id: entry.id, candidateId: creditCandidate.id, action: "created" });
    return entry;
  } catch (err) {
    results.errors.push({ candidateId: creditCandidate.id, message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

function pf2ImportApi(env) {
  return env.pf2Import ?? env.game?.modules?.get?.("foundry-pf2-import")?.api;
}

function pf2ImportHost(game, fallback) {
  const source = game?.settings?.get?.("foundry-pf2-import", "source");
  if (source === "pf2") return String(game.settings.get("foundry-pf2-import", "baseUrl") || "").replace(/\/$/, "");
  return String(fallback || "http://localhost:3333").replace(/\/$/, "");
}

function warnPf2Host(env) {
  if (env._fpiHostWarned) return;
  env._fpiHostWarned = true;
  const bridge = String(env.pf2BaseUrl || "").replace(/\/$/, "");
  const fpi = pf2ImportHost(env.game, env.pf2BaseUrl);
  try {
    if (bridge && fpi && new URL(bridge).host !== new URL(fpi).host) {
      console.warn(`amba-bridge | PF2 Import is reading ${fpi}, but the AMBA bridge PF2 Search base URL is ${bridge}.`);
    }
  } catch {
    // ignore a bad URL
  }
}

export async function lookupMonsterId(base, name, level, fetchImpl) {
  const url = new URL("/api/monsters", base);
  url.searchParams.set("gameSystem", "PF2");
  url.searchParams.set("name", name);
  url.searchParams.set("limit", "20");
  const res = await fetchImpl(url, { credentials: "omit", signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  const data = await res.json();
  const want = normalizeCreatureName(name);
  const matches = (data?.rows ?? []).filter((row) => normalizeCreatureName(row.Name ?? row.name) === want);
  if (!matches.length) return null;
  const levelGiven = level != null && level !== "" && Number.isFinite(Number(level));
  const pool = levelGiven
    ? matches.filter((row) => Number(row.Level ?? row.level) === Number(level))
    : matches;
  if (!levelGiven && pool.length !== 1) return null;
  if (levelGiven && pool.length === 0) return null;
  const ids = [...new Set(pool.map((row) => row.MonsterId ?? row.monsterId ?? row.id).filter((id) => id != null).map(Number))];
  if (ids.length !== 1 || !Number.isFinite(ids[0]) || ids[0] === 0) return null;
  return ids[0];
}

function normalizeCreatureName(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Create data for a folder AMBA files an actor into, recording that folder so a later GM move is recognised. */
function withFiledFolder(data, folderId) {
  data.folder = folderId;
  data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), filedFolderId: folderId } };
  return data;
}

/** PF2 Import returns the world actor it already made. A second encounter needs its own copy. */
async function copyActorIntoFolder(actor, folderId, env) {
  const current = actorFolderId(actor);
  if (!actor || !folderId || !current || current === folderId || typeof env.Actor?.create !== "function") return actor;
  const raw = typeof actor.toObject === "function" ? actor.toObject() : { ...actor };
  const source = JSON.parse(JSON.stringify(raw));
  delete source._id;
  return env.Actor.create(withFiledFolder(source, folderId));
}

async function importWithPf2(candidate, env, results, folderId) {
  const api = pf2ImportApi(env);
  if (!api?.importMonster) return null;
  warnPf2Host(env);
  let id = candidate.pf2e?.monsterId ?? monsterIdFromMediaUrl(candidate.media?.url);
  if (id == null || Number(id) === 0 || Number.isNaN(Number(id))) {
    try {
      id = await lookupMonsterId(pf2ImportHost(env.game, env.pf2BaseUrl), creatureActorName(candidate), candidate.pf2e?.searchHints?.level, env.fetch ?? globalThis.fetch);
    } catch (err) {
      console.warn("amba-bridge | PF2 Search lookup", err instanceof Error ? err.message : err);
      return null;
    }
  }
  if (id == null || Number(id) === 0 || Number.isNaN(Number(id))) return null;
  let imported;
  try {
    imported = await api.importMonster(Number(id));
  } catch (err) {
    console.warn("amba-bridge | PF2 Import", candidate.title, err instanceof Error ? err.message : err);
    return null;
  }
  const importedActor = imported?.actor;
  if (!importedActor) return null;
  // Tests keep actors in a plain array. A live world collection already contains the import.
  const worldActors = env.game?.actors;
  if (Array.isArray(worldActors) && !worldActors.some((doc) => doc?.id === importedActor.id)) {
    worldActors.push(importedActor);
  }
  const createdNew = imported.action === "created";
  const filed = createdNew
    ? await fileActorInFolder(importedActor, folderId, { move: true })
    : await copyActorIntoFolder(importedActor, folderId, env);
  const copied = !createdNew && filed !== importedActor;
  let actor = filed;
  if (typeof actor.update === "function") {
    const flagData = creatureFlags(candidate, actor, { monsterId: Number(id) });
    rehydratePrototypeToken(actor);
    await updateActor(actor, { [`flags.${FLAG_SCOPE}`]: flagData });
    // Dotted flag updates land on the document in Foundry. Plain test doubles ignore that key.
    assignPlain(actor, "flags", { ...(actor.flags ?? {}), [FLAG_SCOPE]: flagData });
  }
  await applyActorPortraitSafely(actor, candidate, env, results);
  await ensureCreatureActorName(actor, candidate);
  results.actors.push({
    id: actor.id,
    candidateId: candidate.id,
    action: copied ? "created" : imported.action ?? "imported",
    source: "pf2-import",
  });
  return actor;
}

function pf2ArtBase(env) {
  const source = pf2ArtSetting(env, "source");
  return (source === "local" ? "http://localhost:3333" : safeHttpOrigin(pf2ArtSetting(env, "baseUrl"))) || safeHttpOrigin(env.pf2BaseUrl) || "https://pf2.unwhelm.online";
}

function pf2ArtSettings(env) {
  return { base: pf2ArtBase(env), password: pf2ArtSetting(env, "artPassword") ?? "" };
}

function pf2ArtSetting(env, key) {
  if (!env.game?.user?.isGM) return undefined;
  try { return env.game.settings?.get?.("foundry-pf2-import", key); }
  catch { return undefined; } // optional module not installed/registered
}

export function isPf2PortraitApiUrl(remote) {
  if (typeof remote !== "string" || !remote.trim()) return false;
  try {
    const path = new URL(remote, "https://placeholder.invalid").pathname;
    return /^\/api\/(monsters|user-monsters)\/(-?\d+)\/image(\/thumb)?$/i.test(path);
  } catch {
    return false;
  }
}

/** Non-PF2 artwork URL from the publish manifest (used when PF2 /image fetch fails). */
export function ambaPortraitUrl(candidate, env) {
  const raw = candidate?.media?.url;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const remote = absoluteAssetUrl(env.baseUrl, raw.trim());
  if (!remote || isPf2PortraitApiUrl(remote)) return undefined;
  return remote;
}

function protectedPf2ArtUrl(remote, env) {
  if (!env.game?.user?.isGM) return null;
  const parsed = new URL(remote);
  const origins = new Set([
    safeHttpOrigin(env.pf2BaseUrl),
    pf2ArtBase(env),
    pf2ArtSetting(env, "source") === "local" ? "http://localhost:3333" : undefined,
  ].filter(Boolean));
  if (!origins.has(parsed.origin)) return null;
  if (!isPf2PortraitApiUrl(remote)) return null;
  const match = parsed.pathname.match(/^\/api\/(monsters|user-monsters)\/(-?\d+)\/image(\/thumb)?$/i);
  if (!match || Number(match[2]) === 0) return null;
  const id = match[1] === "user-monsters" ? -Math.abs(Number(match[2])) : Number(match[2]);
  return { origin: parsed.origin, url: parsed.origin + monsterArtPath(id, Boolean(match[3])) + parsed.search };
}

/** Only configured PF2 artwork endpoints receive credentialed requests or an unlock. */
export async function fetchPublishAsset(remote, candidate, env, fetchImpl = env.fetch ?? globalThis.fetch) {
  const art = ["creature", "hazard"].includes(candidate.kind) ? protectedPf2ArtUrl(remote, env) : null;
  if (!art) return fetchImpl(remote, { credentials: "omit", signal: AbortSignal.timeout(120000) });
  const get = () => fetchImpl(art.url, {
    credentials: "include", redirect: "error", signal: AbortSignal.timeout(120000),
  });
  // Reuse a valid browser cookie if available. An expired or blocked cookie gets exactly one fresh unlock.
  const first = await get();
  if (first.status !== 401 && first.status !== 403) return first;
  invalidatePf2ArtUnlock(art.origin);
  const password = pf2ArtSetting(env, "artPassword");
  if (typeof password !== "string" || !password) {
    throw new Error("PF2 artwork is locked; configure the GM's PF2 Import art password");
  }
  const unlocked = await unlockPf2Art(art.origin, password, fetchImpl);
  if (!unlocked.ok) throw new Error(`PF2 art unlock failed (${unlocked.status}); check PF2 Import art password and connection`);
  const retry = await get();
  if (retry.status === 401 || retry.status === 403) {
    invalidatePf2ArtUnlock(art.origin);
    throw new Error(`PF2 artwork remains locked (${retry.status}) after unlock; check browser cookie/CORS settings`);
  }
  return retry;
}

function redactMediaMessage(value) {
  return String(value ?? "").replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1");
}

async function applyActorPortraitSafely(actor, candidate, env, results) {
  const label = candidate.kind === "hazard" ? "Hazard" : "Creature";
  try {
    await applyActorPortrait(actor, candidate, env, (reason) => {
      results.skipped.push({ candidateId: candidate.id, reason: label + " artwork: " + redactMediaMessage(reason) });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.errors.push({ candidateId: candidate.id, message: `${label} art was not copied (${redactMediaMessage(message)})` });
  }
}

/**
 * #441: a roster NPC image that Bridge itself applied earlier may be replaced by newer AMBA art.
 * Anything else that is not a default silhouette is treated as GM-customized and kept.
 */
function bridgeAppliedNpcArt(current, recorded, candidate, env) {
  if (typeof current !== "string" || !current) return false;
  if (env?.manifest?.overwriteNpcArt === true) return true;
  const path = current.split("?")[0];
  if (typeof recorded === "string" && recorded && recorded.split("?")[0] === path) return true;
  if (recorded) return false;
  // Actors published before #441 have no record: recognize Bridge's own staged file name.
  const id = String(candidate.ambaId ?? candidate.id ?? "").replace(/[^A-Za-z0-9_-]+/g, "");
  if (!id || !/\/amba\//.test(path)) return false;
  const file = path.split("/").pop() ?? "";
  return file.startsWith(id + "-") && /-[0-9a-f]{8}\.[a-z0-9]+$/i.test(file);
}

/** Point NPC public-note art at the world copy; reuse the staged portrait when it is the same picture. */
function localizeNpcArtImages(candidate, env) {
  const description = candidate.npcNotes.description;
  const portrait = foundryTokenSrc(env.stagedPathFor?.(candidate.id));
  const portraitUrl = typeof candidate.media?.url === "string" ? candidate.media.url : "";
  return rewriteJournalImageRefs(description, (src) => {
    const local = env.stagedJournalSrc?.(src);
    if (typeof local === "string" && local) return local;
    if (portrait && portraitUrl && src === portraitUrl) return portrait;
    return undefined;
  });
}

/** Actor sidebar reads img. Token texture alone leaves every row on the mystery-man silhouette. */
export async function applyActorPortrait(actor, candidate, env, report = () => {}) {
  rehydratePrototypeToken(actor);
  let src = foundryTokenSrc(env.stagedPathFor?.(candidate.id));
  const ambaUrl = ambaPortraitUrl(candidate, env);
  const needsFetch =
    !src &&
    actor &&
    candidate.kind === "creature" &&
    (ambaUrl ||
      isDefaultPortrait(actor.img) ||
      isDefaultPortrait(actor.prototypeToken?.texture?.src));
  if (needsFetch) {
    const { base, password } = pf2ArtSettings(env);
    const art = await importCreatureArt({
      baseUrl: base,
      password,
      name: creatureActorName(candidate),
      level: candidate.pf2e?.searchHints?.level,
      monsterId: candidate.pf2e?.monsterId ?? monsterIdFromMediaUrl(candidate.media?.url),
      ambaImageUrl: ambaUrl,
      moduleId: env.moduleId ?? "module",
      worldId: env.game?.world?.id,
      currentImg: actor.img,
      currentTokenSrc: actor.prototypeToken?.texture?.src,
      FilePicker: foundryFilePicker(env),
      fetchImpl: env.fetch ?? globalThis.fetch,
    });
    src = foundryTokenSrc(art?.img) ?? foundryTokenSrc(art?.tokenSrc);
    // A letter fallback is not a successful portrait download.
    if (candidate.media?.url) {
      if (art?.warning) report(art.warning);
      if (!art?.img || !foundryTokenSrc(art.img)) report(src ? "Portrait unavailable; using letter fallback where eligible." : "Portrait unavailable; existing/default art retained.");
      else report("Portrait recovered by the existing fallback.");
    }
  }
  if (!src || !actor) {
    if (candidate.kind === "hazard" && candidate.media?.url) report("No staged hazard artwork; existing/default art retained.");
    return actor;
  }
  const update = {};
  const npc = candidate.kind === "narrative-npc";
  const applied = actor.flags?.[FLAG_SCOPE] ?? {};
  if (actor.img !== src && (isDefaultPortrait(actor.img) || (npc && bridgeAppliedNpcArt(actor.img, applied.npcPortraitSrc, candidate, env)))) update.img = src;
  const tokenSrc = actor.prototypeToken?.texture?.src;
  if (tokenSrc !== src && (isDefaultPortrait(tokenSrc) || (npc && bridgeAppliedNpcArt(tokenSrc, applied.npcTokenSrc, candidate, env)))) update["prototypeToken.texture.src"] = src;
  if (npc) {
    // Record the art Bridge applied so a later AMBA art change can replace it while GM art stays.
    if ((update.img || actor.img === src) && applied.npcPortraitSrc !== src) update["flags." + FLAG_SCOPE + ".npcPortraitSrc"] = src;
    if ((update["prototypeToken.texture.src"] || tokenSrc === src) && applied.npcTokenSrc !== src) update["flags." + FLAG_SCOPE + ".npcTokenSrc"] = src;
  }
  if (!Object.keys(update).length) return actor;
  if (npc && Object.keys(update).every((key) => key.startsWith("flags."))) {
    if (typeof actor.update === "function") await updateActor(actor, update);
    return actor;
  }
  if (typeof actor.update === "function") {
    // Foundry refreshes embedded documents after update. Replacing prototypeToken
    // with a plain object here breaks Actor#getTokenDocument in v14.
    await updateActor(actor, update);
  } else {
    // Keep plain-object behavior for unit test doubles that do not implement update.
    if (npc && typeof actor === "object") {
      const flagPatch = {};
      if (update["flags." + FLAG_SCOPE + ".npcPortraitSrc"]) flagPatch.npcPortraitSrc = src;
      if (update["flags." + FLAG_SCOPE + ".npcTokenSrc"]) flagPatch.npcTokenSrc = src;
      if (Object.keys(flagPatch).length) assignPlain(actor, "flags", { ...(actor.flags ?? {}), [FLAG_SCOPE]: { ...(actor.flags?.[FLAG_SCOPE] ?? {}), ...flagPatch } });
    }
    if (update.img) assignPlain(actor, "img", src);
    if (update["prototypeToken.texture.src"]) {
      assignPlain(actor, "prototypeToken", {
        ...(actor.prototypeToken ?? {}),
        texture: { ...(actor.prototypeToken?.texture ?? {}), src },
      });
    }
  }
  return actor;
}

export async function ensureCreatureActorName(actor, candidate) {
  rehydratePrototypeToken(actor);
  const name = creatureActorName(candidate);
  if (!actor || !name) return actor;
  const tokenName = actor.prototypeToken?.name;
  const needsName = actor.name !== name;
  const needsToken = tokenName != null && stripEncounterCountFromName(tokenName) !== name;
  if (!needsName && !needsToken) return actor;
  const update = {};
  if (needsName) update.name = name;
  if (needsToken || needsName) update["prototypeToken.name"] = name;
  if (typeof actor.update === "function") {
    // Let Foundry maintain the embedded TokenDocument instance in memory.
    await updateActor(actor, update);
  } else {
    // Test doubles use plain data rather than embedded Foundry documents.
    assignPlain(actor, "name", name);
    assignPlain(actor, "prototypeToken", { ...(actor.prototypeToken ?? {}), name });
  }
  return actor;
}

function folderParentId(folder) {
  if (!folder?.folder) return undefined;
  return typeof folder.folder === "string" ? folder.folder : folder.folder.id;
}

function findFolder(env, folderType, folderName, parentId) {
  const name = trimmedName(folderName);
  if (!name) return undefined;
  const parent = parentId || undefined;
  return contents(env.game?.folders).find(
    (folder) => folder.type === folderType && folder.name === name && (folderParentId(folder) || undefined) === parent
  );
}

/** Folder chain for the Scenes sidebar: act down to the parent of this scene, not a folder named after the scene itself. */
function sceneSidebarPath(candidate) {
  const path = Array.isArray(candidate.folderPath) ? candidate.folderPath.map((name) => trimmedName(name)).filter(Boolean) : [];
  const title = trimmedName(candidate.title);
  if (title && path[path.length - 1] === title) path.pop();
  return path;
}

function actorFolderId(actor) {
  const current = actor?.folder;
  if (current == null || current === "") return undefined;
  return typeof current === "string" ? current : current.id;
}

/**
 * True when the actor sits in a folder the GM chose after AMBA filed it.
 * AMBA records the folder it filed an actor into (flags.amba-bridge.filedFolderId).
 * No record means an older publish filed it, so its folder is not a GM decision.
 */
export function actorMovedByGm(actor) {
  const filed = actor?.flags?.[FLAG_SCOPE]?.filedFolderId;
  const current = actorFolderId(actor);
  return Boolean(filed && current && filed !== current);
}

/**
 * File an actor into folderId.
 * move is for an actor this run just imported: PF2 Import often files it into the
 * open scene folder before we can nest it under the encounter.
 * reclaim is for an actor that already belongs to this placement (matched by its
 * artifact id): an earlier publish or an old folder layout left it somewhere else,
 * so it moves into the encounter folder unless the GM moved it after AMBA filed it.
 * Any other reused actor stays where the GM put it.
 */
async function fileActorInFolder(actor, folderId, { move = false, reclaim = false } = {}) {
  if (!actor || !folderId || typeof actor.update !== "function") return actor;
  const current = actorFolderId(actor);
  if (current === folderId) return actor;
  if (current && !move && !(reclaim && !actorMovedByGm(actor))) return actor;
  await actor.update({ folder: folderId, [`flags.${FLAG_SCOPE}.filedFolderId`]: folderId });
  assignPlain(actor, "folder", folderId);
  assignPlain(actor, "flags", {
    ...(actor.flags ?? {}),
    [FLAG_SCOPE]: { ...(actor.flags?.[FLAG_SCOPE] ?? {}), filedFolderId: folderId },
  });
  return actor;
}

/**
 * v14 sometimes leaves actor.prototypeToken as the plain update payload, so
 * Actor#getTokenDocument throws "this.prototypeToken.toObject is not a function".
 */
function attachPrototypeTokenToObject(proto) {
  if (!proto || typeof proto !== "object" || typeof proto.toObject === "function") return proto;
  if (!proto.flags || typeof proto.flags !== "object") proto.flags = {};
  if (!proto.flags.pf2e || typeof proto.flags.pf2e !== "object") proto.flags.pf2e = {};
  Object.defineProperty(proto, "toObject", {
    configurable: true,
    enumerable: false,
    value() {
      const data = {};
      for (const [key, value] of Object.entries(this)) {
        if (typeof value === "function") continue;
        data[key] = value;
      }
      return data;
    },
  });
  return proto;
}

function rehydratePrototypeToken(actor) {
  if (!actor?.prototypeToken || typeof actor.prototypeToken.toObject === "function") return;
  if (typeof actor.prepareData === "function") {
    try { actor.prepareData(); } catch { /* document may already be prepared */ }
  }
  if (typeof actor.prototypeToken?.toObject === "function") return;
  const TokenDocument = globalThis.foundry?.documents?.TokenDocument ?? globalThis.TokenDocument;
  const source = actor._source?.prototypeToken ?? actor.prototypeToken;
  if (typeof TokenDocument === "function" && source) {
    try {
      const data = typeof source.toObject === "function" ? source.toObject() : source;
      const doc = new TokenDocument(data, { parent: actor });
      if (typeof doc.toObject === "function") {
        actor._prototypeToken = doc;
        if (typeof actor.prototypeToken?.toObject !== "function") actor.prototypeToken = doc;
      }
    } catch {
      // getter-only prototypeToken, or TokenDocument rejected the plain payload
    }
  }
  if (typeof actor.prototypeToken?.toObject === "function") return;
  attachPrototypeTokenToObject(actor.prototypeToken);
  if (actor._source?.prototypeToken && actor._source.prototypeToken !== actor.prototypeToken) {
    attachPrototypeTokenToObject(actor._source.prototypeToken);
  }
}

async function updateActor(actor, update) {
  rehydratePrototypeToken(actor);
  try {
    await actor.update(update);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("toObject is not a function")) throw err;
  } finally {
    rehydratePrototypeToken(actor);
  }
}

/** Token create payload when the live prototype is a plain object. */
export function tokenCreateData(actor, overrides = {}) {
  const proto = actor?.prototypeToken;
  const base = typeof proto?.toObject === "function"
    ? proto.toObject()
    : {
        name: proto?.name ?? actor?.name,
        width: proto?.width,
        height: proto?.height,
        texture: proto?.texture ? { ...proto.texture } : actor?.img ? { src: actor.img } : undefined,
      };
  return {
    ...base,
    ...overrides,
    actorId: actor?.id ?? base.actorId,
    texture: { ...(base.texture ?? {}), ...(overrides.texture ?? {}) },
    flags: { ...(base.flags ?? {}), ...(overrides.flags ?? {}) },
  };
}

/** Write a field on a plain test double. Foundry documents reject this with "Cannot set property folder of #<Actor>". */
function assignPlain(target, key, value) {
  if (!target || typeof target !== "object") return;
  const desc = Object.getOwnPropertyDescriptor(target, key) ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target) ?? {}, key);
  if (desc && desc.writable === false) return;
  if (desc && typeof desc.get === "function" && typeof desc.set !== "function") return;
  try {
    target[key] = value;
  } catch {
    // sealed document
  }
}

/**
 * Reuse or create a sidebar folder by name and Foundry type under an optional parent.
 * Blank means no folder. adoptFromParentId moves a same-named folder that a previous
 * publish left on the adventure, once the scene now belongs under an act.
 */
async function ensureFolder(env, folderType, folderName, parentId, adoptFromParentId) {
  const name = typeof folderName === "string" ? folderName.trim() : "";
  if (!name) return undefined;
  const Folder = env.Folder;
  if (typeof Folder?.create !== "function") return undefined;
  const parent = parentId || undefined;
  const type = folderType || "Actor";
  // Tests pass a plain array. A live world uses FoldersCollection, which is not an array
  // and implements .get. Replacing it drops every later Actor/Item create with
  // "collection.get is not a function".
  const foldersCollection = env.game?.folders;
  const foldersArePlain = Array.isArray(foldersCollection);
  const folders = contents(foldersCollection);
  const existing = folders.find(
    (folder) => folder.type === type && folder.name === name && (folderParentId(folder) || undefined) === parent
  );
  if (existing) return existing;
  const adoptFrom = adoptFromParentId || undefined;
  if (parent && adoptFrom && adoptFrom !== parent) {
    const misplaced = folders.find(
      (folder) => folder.type === type && folder.name === name && folderParentId(folder) === adoptFrom
    );
    if (misplaced && typeof misplaced.update === "function") {
      await misplaced.update({ folder: parent });
      assignPlain(misplaced, "folder", parent);
      return misplaced;
    }
  }
  const created = await Folder.create({ name, type, ...(parent ? { folder: parent } : {}) });
  if (foldersArePlain) foldersCollection.push(created);
  return created;
}

async function ensureActorFolder(env, folderName, parentId) {
  return ensureFolder(env, "Actor", folderName, parentId);
}

/**
 * One sidebar chain for every Foundry type: act, then scene, then area.
 * The adventure module title is not a folder. A folder a previous publish left
 * under that title is moved under the act when the same name is created there.
 */
export async function folderForPath(env, folderType, manifest, path) {
  const moduleName = trimmedName(manifest.source?.moduleTitle);
  const legacyModule = moduleName ? findFolder(env, folderType, moduleName, undefined) : undefined;
  let parent;
  for (const raw of path) {
    const name = trimmedName(raw);
    if (!name || (name === moduleName && name !== "NPCs")) continue;
    parent = await ensureFolder(env, folderType, name, parent?.id, legacyModule?.id);
  }
  return parent;
}

function trimmedName(value) {
  return typeof value === "string" ? value.trim() : "";
}

function encounterFolderName(candidate, manifest) {
  if (trimmedName(candidate.folderName)) return trimmedName(candidate.folderName);
  if (trimmedName(candidate.actorFolder)) return trimmedName(candidate.actorFolder);
  const scope = manifest.source?.scope;
  if (scope?.kind === "encounter" && trimmedName(scope.title)) return trimmedName(scope.title);
  return trimmedName(manifest.source?.folderName);
}

/**
 * Act / scene / area, the same chain folderPath uses for items, journals, and scenes.
 * Without folderPath: folderName is the scene or subscene, actorFolder is the encounter
 * container ("Area 1 - ."). When they differ, the encounter is its own folder under the scene.
 * A read-aloud title such as "Main" is not a container and is never a folder.
 * The adventure module title is never a folder.
 */
async function actorFolderForCandidate(env, candidate, manifest) {
  if (Array.isArray(candidate.folderPath) && candidate.folderPath.length) {
    return folderForPath(env, "Actor", manifest, candidate.folderPath);
  }
  const moduleName = trimmedName(manifest.source?.moduleTitle);
  const sceneName = trimmedName(candidate.folderName);
  const explicit = trimmedName(candidate.actorFolder);
  const areaName = explicit && explicit !== sceneName ? explicit : "";
  const sceneFolder = sceneName && sceneName !== moduleName ? await ensureActorFolder(env, sceneName) : undefined;
  if (areaName && areaName !== sceneName && areaName !== moduleName) {
    return ensureActorFolder(env, areaName, sceneFolder?.id);
  }
  if (sceneFolder) return sceneFolder;
  const fallback = encounterFolderName(candidate, manifest);
  if (!fallback || fallback === moduleName) return undefined;
  return ensureActorFolder(env, fallback, sceneFolder?.id);
}

/** Learn the PF2 monster id so later copies match the Foundry actor by that id. */
async function ensureCreatureKey(candidate, env) {
  if (candidate?.kind !== "creature" || creatureActorKey(candidate)) return;
  const fromUrl = monsterIdFromMediaUrl(candidate.media?.url);
  if (fromUrl) {
    candidate.pf2e = { ...(candidate.pf2e ?? {}), monsterId: fromUrl };
    return;
  }
  if (candidate.pf2e?.compendiumUuid) return;
  try {
    const id = await lookupMonsterId(
      pf2ImportHost(env.game, env.pf2BaseUrl),
      creatureActorName(candidate),
      candidate.pf2e?.searchHints?.level,
      env.fetch ?? globalThis.fetch,
    );
    if (id) candidate.pf2e = { ...(candidate.pf2e ?? {}), monsterId: id };
  } catch (err) {
    console.warn("amba-bridge | creature id lookup", err instanceof Error ? err.message : err);
  }
}

function sourceTextFingerprint(candidate) {
  return creatureSourceRevision({ ...candidate, pf2e: { ...(candidate.pf2e ?? {}), stats: null } });
}

function creatureFlags(candidate, actor, extra = {}) {
  const key = creatureActorKey(candidate);
  return {
    ...(candidate.provenance ?? {}),
    ambaId: candidate.ambaId,
    ...(key ? { actorKey: key } : {}),
    ...(candidate.kind === "creature" ? { sourceRevision: creatureSourceRevision(candidate) } : {}),
    ...(actor?.id ? { foundryActorId: actor.id } : {}),
    ...extra,
  };
}

/** Merge only AMBA's namespace; other modules' flags are never claimed. */
export function mergeOwnedActorFlags(existingFlags, candidate, actor, extra = {}) {
  return {
    ...(existingFlags ?? {}),
    [FLAG_SCOPE]: {
      ...(existingFlags?.[FLAG_SCOPE] ?? {}),
      ...creatureFlags(candidate, actor, extra),
    },
  };
}

/** Drop this placement's link so the next publish does not bind the new creature to the old sheet. */
async function releaseActorPlacement(actor) {
  const flags = { ...(actor?.flags?.[FLAG_SCOPE] ?? {}) };
  delete flags.artifactId;
  delete flags.sourceObjectId;
  delete flags.ambaId;
  flags.superseded = true;
  const merged = { ...(actor.flags ?? {}), [FLAG_SCOPE]: flags };
  await updateActor(actor, {
    [`flags.${FLAG_SCOPE}`]: {
      ...flags,
      "-=artifactId": null,
      "-=sourceObjectId": null,
      "-=ambaId": null,
    },
  });
  assignPlain(actor, "flags", merged);
}

/** Name-only roster NPC. PF2e fills the sheet; do not send a hand-built system. */
function narrativeNpcSystem(candidate) {
  return narrativeNpcActorSystem(candidate, pf2eNpcSystem);
}

function narrativeNpcItems(candidate) {
  return candidate.pf2e?.stats ? strikeItems(candidate) : [];
}

async function applyNarrativeNpcNotes(actor, candidate, env) {
  const system = narrativeNpcSystem(candidate);
  const nextPublic = system?.details?.publicNotes ?? "";
  const currentPublic = actor?.system?.details?.publicNotes ?? "";
  const migration = await migrateNpcPrivateNotes(actor, candidate, env);
  if (!migration.ok) return migration;
  if (system && nextPublic !== currentPublic && typeof actor?.update === "function") {
    const details = { ...system.details };
    delete details.privateNotes;
    await actor.update({ system: { ...system, details } });
  }
  return migration;
}

async function upsertNarrativeNpc(candidate, env, results, folderId) {
  const { game, Actor } = env;
  const existing = findActorForCandidate(contents(game?.actors), candidate, folderId);
  if (existing && shouldSkipWguiActor(existing)) {
    results.skipped.push({ candidateId: candidate.id, reason: "WGUI-owned actor" });
    return null;
  }
  if (existing) {
    await fileActorInFolder(existing, folderId, { reclaim: true });
    const migration = await applyNarrativeNpcNotes(existing, candidate, env);
    if (!migration.ok) {
      results.errors.push({ candidateId: candidate.id, message: `NPC private notes were not migrated (${migration.reason}). Player access was not changed.` });
      return existing;
    }
    await applyActorPortrait(existing, candidate, env);
    await applyNpcShareReset(existing, env, results, candidate);
    results.actors.push({ id: existing.id, candidateId: candidate.id, action: "reused" });
    return existing;
  }
  if (typeof Actor?.create !== "function") {
    results.errors.push({ candidateId: candidate.id, message: "Actor.create is unavailable" });
    return null;
  }
  const name = trimmedName(candidate.title) || "NPC";
  const system = narrativeNpcSystem(candidate);
  const items = narrativeNpcItems(candidate);
  let data = withFlags({ name, type: "npc", ...(system ? { system } : {}), ...(items.length ? { items } : {}) }, candidate);
  if (folderId) data = withFiledFolder(data, folderId);
  const actor = await Actor.create(data);
  await fileActorInFolder(actor, folderId, { move: true });
  const migration = await migrateNpcPrivateNotes(actor, candidate, env);
  if (!migration.ok) {
    results.errors.push({ candidateId: candidate.id, message: `NPC private companion was not created (${migration.reason}). No player permission was granted.` });
  }
  await applyActorPortrait(actor, candidate, env);
  results.actors.push({ id: actor.id, candidateId: candidate.id, action: "created" });
  return actor;
}

async function applyNpcShareReset(actor, env, results, candidate) {
  if (env?.manifest?.resetGmNpcSharing !== true) return;
  const bridgeIds = actor?.flags?.[FLAG_SCOPE]?.bridgeSharedUserIds ?? [];
  const { ownership, revoked } = resetBridgeGrants(actor.ownership, bridgeIds);
  if (!revoked.length) return;
  if (typeof actor.update === "function") {
    await actor.update({ ownership, [`flags.${FLAG_SCOPE}.bridgeSharedUserIds`]: [] });
  }
  assignPlain(actor, "ownership", ownership);
  results.skipped.push({
    candidateId: candidate.id,
    reason: `Reset ${revoked.length} AMBA NPC observer grant(s). Manual ownership, notes, and tokens were left in place.`,
  });
}

async function upsertActor(candidate, env, results, folderId) {
  const { game, Actor, fromUuid } = env;
  if (candidate.actorType === "loot" || candidate.kind === "loot") return upsertLootActor(candidate, env, results, folderId);
  await ensureCreatureKey(candidate, env);
  let existing = findActorForCandidate(contents(game?.actors), candidate, folderId);
  if (existing && shouldSkipWguiActor(existing)) {
    results.skipped.push({ candidateId: candidate.id, reason: "WGUI-owned actor" });
    return null;
  }
  const creatureKey = creatureActorKey(candidate);
  let sameCreature = creatureKey && existing?.flags?.[FLAG_SCOPE] && (
    existing.flags[FLAG_SCOPE].actorKey === creatureKey
    || (existing.flags[FLAG_SCOPE].monsterId != null && `pf2:${Number(existing.flags[FLAG_SCOPE].monsterId)}` === creatureKey)
    || (existing.flags[FLAG_SCOPE].compendiumUuid && `pack:${existing.flags[FLAG_SCOPE].compendiumUuid}` === creatureKey)
  );
  let samePlacement = Boolean(existing && findDocumentByUpsertKey([existing], candidate));
  let mechanicsUpdated = false;
  if (existing && candidate.kind === "creature") {
    const block = creatureRefreshBlockReason(existing, candidate, creatureKey);
    if (block) {
      // Never downgrade a full native compendium/PF2 Import Actor to a typed
      // partial stat sheet. This refresh path is only for tracked typed Actors.
      const nativeOrCombat = Boolean(candidate.pf2e?.compendiumUuid) || !candidate.pf2e?.stats || actorInStartedCombat(game, existing.id);
      if (/source identity changed/.test(block) && nativeOrCombat) {
        const kept = existing;
        await releaseActorPlacement(kept);
        results.skipped.push({
          candidateId: candidate.id,
          reason: `${kept.name ?? "Actor"} kept its current sheet (${block}) A new Actor was published for the updated creature.`,
        });
        existing = undefined;
        sameCreature = false;
        samePlacement = false;
      } else if (nativeOrCombat) {
        results.errors.push({ candidateId: candidate.id, message: block + " Native or started-combat replacement deferred." });
        return null;
      } else {
        const payload = npcCreatePayload(candidate);
        const refresh = await reviewAndApplyTypedCreatureRefresh(existing, payload, {
          block,
          sameCreature: Boolean(sameCreature),
          source: candidate.title,
          sourceText: candidate.pf2e?.statText,
          nextTextFingerprint: sourceTextFingerprint(candidate),
          confirm: env.confirmCreatureRefresh,
          inCombat: () => actorInStartedCombat(game, existing.id),
        });
        if (refresh.declined) {
          results.skipped.push({ candidateId: candidate.id, reason: "GM declined creature mechanics refresh; Actor untouched." });
          return null;
        }
        if (!refresh.ok) {
          results.errors.push({ candidateId: candidate.id, message: `${candidate.title}: ${refresh.reason}` });
          return null;
        }
        const merged = mergeOwnedActorFlags(existing.flags, candidate, existing, { typedMechanics: refresh.baseline });
        await existing.update({ [`flags.${FLAG_SCOPE}`]: merged[FLAG_SCOPE] });
        assignPlain(existing, "flags", merged);
        mechanicsUpdated = true;
      }
    } else if (!existing.flags?.[FLAG_SCOPE]?.sourceRevision) {
      results.skipped.push({ candidateId: candidate.id, reason: "Legacy Actor mechanics are not verified; source revision will not be adopted automatically." });
    }
  }
  // importMonster always creates a world actor. A copy whose creature id is already
  // on an actor in this folder updates that actor.
  if (candidate.kind === "creature" && !sameCreature && !samePlacement) {
    const actor = await importWithPf2(candidate, env, results, folderId);
    if (actor) {
      await fileActorInFolder(actor, folderId, { move: true });
      return actor;
    }
  }
  if (existing) {
    // 0.2.5: an existing fallback hazard is never swapped for a pack actor automatically.
    // Keep the GM's sheet and record the suggested UUID for a later, explicit refresh.
    const fallbackHazard = candidate.kind === "hazard" && candidate.pf2e?.compendiumUuid && !existing.flags?.[FLAG_SCOPE]?.compendiumUuid;
    if (fallbackHazard) {
      results.skipped.push({
        candidateId: candidate.id,
        reason: `Existing fallback hazard kept; compendium match ${candidate.pf2e.packMatch?.name ?? candidate.pf2e.compendiumUuid} is stored as a suggestion, not applied.`,
      });
    }
    await applyActorPortraitSafely(existing, candidate, env, results);
    await ensureCreatureActorName(existing, candidate);
    if (typeof existing.update === "function") {
      rehydratePrototypeToken(existing);
      const mergedFlags = mergeOwnedActorFlags(existing.flags, candidate, existing, fallbackHazard
        ? { suggestedCompendiumUuid: candidate.pf2e.compendiumUuid }
        : {
            monsterId: candidate.pf2e?.monsterId,
            compendiumUuid: candidate.pf2e?.compendiumUuid,
          });
      if (fallbackHazard) delete mergedFlags[FLAG_SCOPE].compendiumUuid;
      if (candidate.kind === "creature" && !mechanicsUpdated && !existing.flags?.[FLAG_SCOPE]?.sourceRevision) {
        delete mergedFlags[FLAG_SCOPE].sourceRevision;
      }
      await updateActor(existing, { [`flags.${FLAG_SCOPE}`]: mergedFlags[FLAG_SCOPE] });
      assignPlain(existing, "flags", mergedFlags);
    }
    // An actor already tied to this placement belongs in this encounter's folder even when an
    // older publish or folder layout left it elsewhere. Another encounter's actor never matches here.
    await fileActorInFolder(existing, folderId, { reclaim: samePlacement });
    results.actors.push({ id: existing.id, candidateId: candidate.id, action: mechanicsUpdated ? "updated" : "reused" });
    return existing;
  }
  const payload = candidate.actorType === "hazard" ? hazardCreatePayload(candidate) : npcCreatePayload(candidate);
  let data;
  let typedPayload;
  const uuid = payload.pf2e?.compendiumUuid;
  if (uuid && typeof fromUuid === "function") {
    const source = await fromUuid(uuid);
    if (source) {
      // V14: WorldCollection#fromCompendium strips _id/folder/sort/ownership and sets _stats.compendiumSource.
      const fromCompendium = game?.actors?.fromCompendium;
      data = plainRecord(
        typeof fromCompendium === "function"
          ? fromCompendium.call(game.actors, source)
          : typeof source.toObject === "function"
            ? source.toObject()
            : source
      );
      delete data._id;
      data = withFlags(data, candidate, {
        compendiumUuid: uuid,
        packName: candidate.pf2e?.packMatch?.name,
        packScore: candidate.pf2e?.packMatch?.score,
        ...(creatureActorKey(candidate) ? { actorKey: creatureActorKey(candidate) } : {}),
        ...(candidate.kind === "creature" ? { sourceRevision: creatureSourceRevision(candidate) } : {}),
      });
      data._stats = { ...(data._stats ?? {}), compendiumSource: uuid };
      const stagedToken = env.stagedPathFor?.(candidate.id);
      const tokenSrc = foundryTokenSrc(env.stagedPathFor?.(candidate.id) ?? payload.prototypeToken?.texture?.src);
      const actorName = creatureActorName(candidate);
      data.name = actorName;
      data.prototypeToken = { ...(data.prototypeToken ?? {}), name: actorName };
      if (tokenSrc) {
        data.prototypeToken = { ...data.prototypeToken, texture: { src: tokenSrc } };
        if (isDefaultPortrait(data.img)) data.img = tokenSrc;
      }
    }
  }
  if (!data) {
    const statsOnly = { ...candidate, pf2e: { ...(candidate.pf2e ?? {}), compendiumUuid: undefined } };
    const fallback = candidate.actorType === "hazard" ? hazardCreatePayload(statsOnly) : npcCreatePayload(statsOnly);
    const { pf2e: _pf2e, ...rest } = fallback;
    if (candidate.kind === "creature" && candidate.pf2e?.stats && !uuid) {
      rest.items = tagTypedStrikes(rest.items);
      typedPayload = rest;
    }
    data = withFlags(rest, candidate, {
      ...(creatureActorKey(candidate) ? { actorKey: creatureActorKey(candidate) } : {}),
      ...(candidate.kind === "creature" ? { sourceRevision: creatureSourceRevision(candidate) } : {}),
    });
    const stagedToken = foundryTokenSrc(env.stagedPathFor?.(candidate.id));
    if (stagedToken) {
      data.prototypeToken = { ...(data.prototypeToken ?? {}), texture: { src: stagedToken } };
      data.img = stagedToken;
    }
  }
  if (folderId) {
    data = withFiledFolder(plainRecord(data), folderId);
  }
  const actor = await Actor.create(data);
  if (typedPayload && typeof actor.update === "function") {
    const merged = mergeOwnedActorFlags(actor.flags, candidate, actor, { typedMechanics: { ...typedMechanicsBaseline(actor, typedPayload), sourceTextFingerprint: sourceTextFingerprint(candidate) } });
    await updateActor(actor, { [`flags.${FLAG_SCOPE}`]: merged[FLAG_SCOPE] });
    assignPlain(actor, "flags", merged);
  }
  await applyActorPortraitSafely(actor, candidate, env, results);
  await fileActorInFolder(actor, folderId);
  results.actors.push({
    id: actor.id,
    candidateId: candidate.id,
    action: "created",
    source: uuid && data._stats?.compendiumSource === uuid ? "compendium" : "amba-stats",
    ...(candidate.pf2e?.packMatch
      ? { packName: candidate.pf2e.packMatch.name, packScore: candidate.pf2e.packMatch.score, packUuid: candidate.pf2e.packMatch.uuid }
      : {}),
  });
  return actor;
}

/**
 * PF2e loot actor for a treasure spot ("Clay Guardians Chest"). Reused by the treasure
 * artifact id. Inventory is filled only when the actor is new: items the GM handed out
 * are never restored. Old treasure journals and world Items are left where they are.
 */
/** Materialize a verified system currency or spell scroll, not a generic consumable. */
export async function materializeNativeLoot(row, fromUuid) {
  const native = (uuid, pack) => typeof uuid === "string" && uuid.startsWith(`Compendium.pf2e.${pack}.Item.`);
  if (!native(row.compendiumUuid, "equipment-srd")) throw new Error("Missing verified PF2e equipment source");
  const document = await fromUuid(row.compendiumUuid);
  if (!document || document.uuid !== row.compendiumUuid || (document.documentName && document.documentName !== "Item")) throw new Error("Equipment source changed");
  const data = plainRecord(typeof document.toObject === "function" ? document.toObject() : document);
  const system = data.system;
  if (!system) throw new Error("Equipment source has no system data");
  if (row.coin) {
    const denomination = row.coin;
    if (!["pp", "gp", "sp", "cp"].includes(denomination) || data.type !== "treasure" ||
        (system.category !== "coin" && system.stackGroup !== "coins") || system.level?.value !== 0 ||
        system.price?.value?.[denomination] !== 1 || Object.entries(system.price.value).some(([key, value]) => key !== denomination && Number(value) !== 0) ||
        !Number.isSafeInteger(row.quantity) || row.quantity <= 0) throw new Error("Invalid denomination or currency source");
  } else if (row.baseWeapon) {
    const item = row.customItem;
    const expected = itemCreatePayload({ title: row.name, provenance: {}, pf2e: { item } }).system;
    if (data.type !== "weapon" || system.level?.value !== 0 || String(data.name).toLowerCase() !== String(row.baseWeapon).toLowerCase() ||
        !expected.damage || ["dice", "die", "damageType"].some(key => system.damage?.[key] !== expected.damage[key]) ||
        !expected.runes?.potency || !expected.runes?.striking) throw new Error("Invalid native base weapon or rune data");
    system.level = { value: item.level };
    system.runes = { ...(system.runes ?? {}), ...expected.runes };
    system.traits = { ...(system.traits ?? {}), value: [...new Set([...(system.traits?.value ?? []), "magical"])] };
    // The ledger explicitly budgets the enhancement separately from the mundane base.
    system.price = { ...(system.price ?? {}), value: { ...item.price } };
    data.name = row.name;
    system.slug = null;
  } else if (row.scroll || row.wand) {
    const { spellName, baseRank, rank } = row.scroll ?? row.wand;
    const wand = Boolean(row.wand);
    if (!Number.isInteger(baseRank) || baseRank < 1 || !Number.isInteger(rank) || rank < baseRank || rank > (wand ? 9 : 10) ||
        data.type !== "consumable" || system.category !== (wand ? "wand" : "scroll") || system.level?.value !== (wand ? 2 * rank + 1 : 2 * rank - 1) ||
        !native(row.spellUuid, "spells-srd")) throw new Error("Invalid scroll template or rank");
    const spellDoc = await fromUuid(row.spellUuid);
    if (!spellDoc || spellDoc.uuid !== row.spellUuid || (spellDoc.documentName && spellDoc.documentName !== "Item")) throw new Error("Spell source changed");
    const spell = plainRecord(typeof spellDoc.toObject === "function" ? spellDoc.toObject() : spellDoc);
    if (spell.type !== "spell" || String(spell.name).trim().toLowerCase() !== String(spellName).trim().toLowerCase() ||
        spell.system?.level?.value !== baseRank || spell.system?.traits?.value?.includes("cantrip") || spell.system?.traits?.value?.includes("focus") ||
        spell.system?.category?.value === "focus") throw new Error("Spell identity or rank changed");
    const embeddedId = globalThis.foundry?.utils?.randomID?.() ?? spell._id;
    if (typeof embeddedId !== "string" || !embeddedId) throw new Error("Spell has no embedded ID");
    spell._id = embeddedId;
    spell.system.location = { ...(spell.system.location ?? {}), value: null, heightenedLevel: rank };
    system.spell = spell;
    const traits = [...new Set([...(system.traits?.value ?? []), ...(spell.system.traits?.value ?? [])])];
    system.traits = { ...(system.traits ?? {}), rarity: spell.system.traits?.rarity ?? system.traits?.rarity ?? "common",
      value: traits.filter(t => t !== "magical" || !traits.some(trait => ["arcane", "divine", "occult", "primal"].includes(trait))).sort() };
    system.uses = { ...(system.uses ?? {}), value: 1, max: 1, autoDestroy: !wand };
    const label = String(spell.name).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    system.description = { ...(system.description ?? {}), value: `<p>@UUID[${row.spellUuid}]{${label}}</p><hr>${system.description?.value ?? ""}` };
    data.name = `${wand ? "Wand" : "Scroll"} of ${spell.name} (Rank ${rank})`;
    system.slug = null;
  } else throw new Error("Not a structured currency or spell scroll");
  delete data._id;
  data._stats = { ...(data._stats ?? {}), compendiumSource: row.compendiumUuid };
  data.system.quantity = Number.isSafeInteger(row.quantity) && row.quantity > 0 ? row.quantity : 1;
  return data;
}

function lootItemLabel(row) {
  return String(row?.name ?? row?.compendiumUuid ?? "item").trim() || "item";
}

function usableEmbeddedLootItem(item) {
  if (!item || typeof item !== "object") return false;
  const name = String(item.name ?? "").trim();
  const type = String(item.type ?? "").trim();
  return Boolean(name && type && item.system && typeof item.system === "object");
}

async function lookupLootSource(fromUuid, uuid, name, candidate, results) {
  if (typeof fromUuid !== "function") {
    results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${name}: pack lookup unavailable; not created.` });
    return null;
  }
  if (typeof uuid !== "string" || !uuid.trim()) {
    results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${name}: missing compendium UUID; not created.` });
    return null;
  }
  try {
    const source = await fromUuid(uuid);
    if (!source || (source.documentName && source.documentName !== "Item")) {
      results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${name} not found in packs; not invented.` });
      return null;
    }
    if (typeof source.uuid === "string" && source.uuid && source.uuid !== uuid) {
      results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${name}: pack UUID changed; not created.` });
      return null;
    }
    return source;
  } catch (err) {
    results.errors.push({ candidateId: candidate.id, message: `Loot item ${name}: ${err instanceof Error ? err.message : String(err)}` });
    return null;
  }
}

async function embedLootItems(actor, candidate, env, results) {
  const { fromUuid } = env;
  const rows = [];
  for (const row of candidate.loot?.items ?? []) {
    const label = lootItemLabel(row);
    if (row?.unresolved) {
      results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${row.name}: unresolved; not created.` });
      continue;
    }
    if (row?.coin || row?.scroll || row?.wand || row?.baseWeapon) {
      if (row.unresolved || !row.compendiumUuid || typeof fromUuid !== "function") {
        results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${row.name}: verified currency or scroll components unavailable.` });
        continue;
      }
      try {
        const data = await materializeNativeLoot(row, fromUuid);
        if (!usableEmbeddedLootItem(data)) {
          results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${label}: native source was incomplete; not created.` });
          continue;
        }
        data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ambaId: candidate.ambaId, compendiumUuid: row.compendiumUuid, source: "loot" } };
        const safe = await sanitizeEmbeddedLootItem(data, row, candidate, fromUuid, results);
        if (safe) rows.push(safe);
      } catch (err) {
        results.errors.push({ candidateId: candidate.id, message: `Loot item ${row.name}: ${err instanceof Error ? err.message : String(err)}` });
      }
      continue;
    }
    if (row?.customItem) {
      try {
        const data = itemCreatePayload(
          {
            title: row.name,
            ambaId: row.ambaId ?? candidate.ambaId,
            provenance: candidate.provenance,
            pf2e: { item: row.customItem },
            media: row.media,
          },
          env.stagedPathFor?.(row.ambaId) ?? env.stagedPathFor?.(candidate.id)
        );
        if (!usableEmbeddedLootItem(data)) {
          results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${label}: custom item data was incomplete; not created.` });
          continue;
        }
        data.flags = {
          ...(data.flags ?? {}),
          [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), ambaId: row.ambaId ?? candidate.ambaId, source: "loot-custom" },
        };
        const safe = await sanitizeEmbeddedLootItem(data, row, candidate, fromUuid, results);
        if (safe) rows.push(safe);
      } catch (err) {
        results.errors.push({ candidateId: candidate.id, message: `Loot item ${label}: ${err instanceof Error ? err.message : String(err)}` });
      }
      continue;
    }
    const source = await lookupLootSource(fromUuid, row?.compendiumUuid, label, candidate, results);
    if (!source) continue;
    try {
      const item = plainRecord(typeof source.toObject === "function" ? source.toObject() : source);
      delete item._id;
      if (item.type === "kit") {
        results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${row.name ?? item.name}: kit items cannot be added to a loot actor.` });
        continue;
      }
      if (!usableEmbeddedLootItem(item)) {
        results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${label}: pack item was incomplete; not created.` });
        continue;
      }
      item._stats = { ...(item._stats ?? {}), compendiumSource: row.compendiumUuid };
      const quantity = Number(row.quantity);
      if (Number.isInteger(quantity) && quantity > 0) item.system = { ...(item.system ?? {}), quantity };
      if (row?.formula) {
        // WGUI formula rows resolve to the physical item they teach, but remain a
        // distinct purchasable line on the merchant sheet.
        item.name = row.name;
      }
      item.flags = { ...(item.flags ?? {}), [FLAG_SCOPE]: { ambaId: candidate.ambaId, compendiumUuid: row.compendiumUuid, source: "loot" } };
      const safe = await sanitizeEmbeddedLootItem(item, row, candidate, fromUuid, results);
      if (safe) rows.push(safe);
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: `Loot item ${label}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  linkSpecialAmmunition(rows);
  return placeLootRows(actor, rows, candidate, results);
}

async function sanitizeEmbeddedLootItem(item, row, candidate, fromUuid, results) {
  const checked = await sanitizeLootItemLinks(item, fromUuid);
  if (checked.missing.length) {
    row.unresolved = true;
    results.skipped.push({
      candidateId: candidate.id,
      reason: `Loot item ${row.name ?? item.name}: linked document ${checked.missing[0]} could not be found; listed in notes.`,
    });
    return null;
  }
  if (checked.stripped) {
    results.skipped.push({
      candidateId: candidate.id,
      reason: `Loot item ${row.name ?? item.name}: stripped a missing @UUID link so the merchant sheet can open.`,
    });
  }
  return checked.item;
}

function lootNameKey(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function lootRowPresent(row, items) {
  const names = new Set([lootNameKey(row?.name)]);
  if (row?.scroll?.spellName && Number.isInteger(row.scroll.rank)) {
    names.add(lootNameKey(`Scroll of ${row.scroll.spellName} (Rank ${row.scroll.rank})`));
  }
  if (row?.coin === "gp") names.add("gold pieces");
  if (row?.coin === "sp") names.add("silver pieces");
  if (row?.coin === "cp") names.add("copper pieces");
  if (row?.coin === "pp") names.add("platinum pieces");
  return items.some((item) => names.has(lootNameKey(item?.name)));
}

/** Add only the resolved lines that are not already on a never-initialized chest. */
async function embedMissingLootItems(actor, candidate, env, results) {
  const present = contents(actor?.items);
  const missing = (candidate.loot?.items ?? []).filter((row) => !lootRowPresent(row, present));
  if (!missing.length) return 0;
  return embedLootItems(actor, { ...candidate, loot: { ...(candidate.loot ?? {}), items: missing } }, env, results);
}

async function removeBrokenLootItems(actor, row) {
  if (typeof actor?.deleteEmbeddedDocuments !== "function") return;
  const ids = contents(actor.items)
    .filter((item) => lootNameKey(item?.name) === lootNameKey(row?.name) && !usableEmbeddedLootItem(item))
    .map((item) => item.id ?? item._id)
    .filter(Boolean);
  if (!ids.length) return;
  try { await actor.deleteEmbeddedDocuments("Item", ids); }
  catch { /* GM can remove a leftover broken row from the sheet. */ }
}

/** One rejected item must not discard the rest of a shop inventory. */
async function placeLootRows(actor, rows, candidate, results) {
  if (!rows.length || typeof actor.createEmbeddedDocuments !== "function") return 0;
  const ready = rows.filter((row) => usableEmbeddedLootItem(row));
  for (const row of rows) {
    if (usableEmbeddedLootItem(row)) continue;
    results.skipped.push({ candidateId: candidate.id, reason: `Loot item ${lootItemLabel(row)}: incomplete item data; not created.` });
  }
  if (!ready.length) return 0;
  try {
    await actor.createEmbeddedDocuments("Item", ready);
    return ready.length;
  } catch (err) {
    if (ready.length === 1) {
      const name = ready[0]?.name ?? "item";
      results.errors.push({ candidateId: candidate.id, message: `Loot item ${name}: ${err instanceof Error ? err.message : String(err)}` });
      await removeBrokenLootItems(actor, ready[0]);
      return 0;
    }
    let placed = 0;
    for (const row of ready) placed += await placeLootRows(actor, [row], candidate, results);
    return placed;
  }
}

/**
 * Existing loot is never reseeded: an empty chest may have been completely looted.
 * Repair only a single, positively identified embedded AMBA item, without changing
 * its ID, quantity, current uses, or GM-authored mechanics. Missing rows are review
 * notices, not grants. The GM alone can determine whether a missing reward was paid.
 */
function verifiedLootActor(actor, candidate) {
  const key = candidate.provenance?.artifactId ?? candidate.ambaId;
  const moduleId = candidate.provenance?.moduleId;
  const flags = actor?.flags?.[FLAG_SCOPE];
  return actor?.type === "loot" && Boolean(key && moduleId) && flags?.origin === "amba" &&
    flags.moduleId === moduleId && (flags.artifactId ?? flags.ambaId) === key;
}

export async function migrateExistingLoot(actor, candidate, env, results) {
  const key = candidate.provenance?.artifactId ?? candidate.ambaId;
  const moduleId = candidate.provenance?.moduleId;
  const report = (name, reason) => results.skipped.push({ candidateId: candidate.id, reason: `Loot migration: ${name}: ${reason}` });
  if (!verifiedLootActor(actor, candidate)) {
    report(candidate.title, "existing actor provenance not verified; inventory left unchanged");
    return 0;
  }

  const norm = name => String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const rawSystem = item => item?._source?.system ?? item?.system;
  const owned = item => {
    const flags = item?.flags?.[FLAG_SCOPE];
    return (flags?.source === "loot" && flags.ambaId === candidate.ambaId) ||
      (flags?.source === "loot-custom" && flags.artifactId === key && flags.moduleId === moduleId);
  };
  const matching = (row, item) => {
    const names = [norm(row.name)];
    if (row.scroll) names.push(norm(`Scroll of ${row.scroll.spellName} (Rank ${row.scroll.rank})`));
    return names.includes(norm(item?.name));
  };
  const snapshot = item => JSON.stringify({ name: item?.name, type: item?.type, flags: item?.flags?.[FLAG_SCOPE], system: rawSystem(item) });
  let repaired = 0;
  if (!contents(actor.items).length) {
    report(candidate.title, "empty or unreadable inventory; never replenished (GM must verify any unawarded reward)");
    return 0;
  }
  for (const row of candidate.loot?.items ?? []) {
    const weapon = row?.customItem?.type === "weapon" && row.customItem.runes && Object.keys(row.customItem.runes).length;
    if (!row?.coin && !row?.scroll && !weapon) continue;
    const matches = contents(actor.items).filter(item => matching(row, item));
    if (matches.length !== 1) {
      report(row.name, matches.length ? "ambiguous existing stacks; review manually" : "missing or already awarded; never replenished");
      continue;
    }
    const item = matches[0];
    const sys = rawSystem(item);
    const id = item.id ?? item._id;
    if (!id || !owned(item) || !sys || !Number.isSafeInteger(sys.quantity) || sys.quantity <= 0 ||
        (row.quantity != null && (!Number.isSafeInteger(row.quantity) || sys.quantity > row.quantity))) {
      report(row.name, "existing item provenance or remaining quantity uncertain; left unchanged");
      continue;
    }
    // A successful repair is a one-time migration, not a standing instruction to
    // restore mechanics that the GM subsequently removes.
    if (item.flags?.[FLAG_SCOPE]?.lootRepairVersion === 1) continue;
    const before = snapshot(item);
    try {
      const patch = {};
      if (row.coin) {
        // Do not turn an arbitrary treasure into currency or change its value.
        if (item.type !== "treasure" || sys.level?.value !== 0 ||
            sys.price?.value?.[row.coin] !== 1 ||
            Object.entries(sys.price.value).some(([k, v]) => k !== row.coin && Number(v) !== 0)) {
          report(row.name, "existing coin value or type differs; review manually");
          continue;
        }
        if (sys.category === "coin" || sys.stackGroup === "coins") continue;
        if (typeof env.fromUuid !== "function" || row.unresolved || !row.compendiumUuid) throw new Error("verified currency source unavailable");
        const native = await materializeNativeLoot(row, env.fromUuid);
        if (native.system.category === "coin") patch["system.category"] = "coin";
        else if (native.system.stackGroup === "coins") patch["system.stackGroup"] = "coins";
        else throw new Error("native coin schema unavailable");
      } else if (row.scroll) {
        if (item.type !== "consumable" || sys.level?.value !== 2 * row.scroll.rank - 1 ||
            !["other", "scroll"].includes(sys.category)) {
          report(row.name, "existing scroll type, level or category differs; review manually");
          continue;
        }
        if (sys.spell) continue; // A functional or GM-edited spell is never replaced.
        if (sys.uses?.value !== 1 || sys.uses?.max !== 1 || sys.uses?.autoDestroy !== true) {
          report(row.name, "scroll uses are spent or uncertain; left unchanged");
          continue;
        }
        if (typeof env.fromUuid !== "function" || row.unresolved || !row.compendiumUuid || !row.spellUuid) throw new Error("verified spell scroll sources unavailable");
        const native = await materializeNativeLoot(row, env.fromUuid);
        patch["system.category"] = "scroll";
        patch["system.spell"] = native.system.spell;
        patch["system.traits.value"] = [...new Set([...(sys.traits?.value ?? []), ...native.system.traits.value])].sort();
      } else {
        if (item.type !== "weapon" || sys.level?.value !== row.customItem.level) {
          report(row.name, "existing weapon type or level differs; review manually");
          continue;
        }
        const expected = itemCreatePayload({ title: row.name, provenance: {}, pf2e: { item: row.customItem } }).system;
        if (!expected.damage || ["dice", "die", "damageType"].some(k => sys.damage?.[k] !== expected.damage[k])) {
          report(row.name, "base damage differs; refusing to risk double striking dice");
          continue;
        }
        let conflict = false;
        for (const rune of ["potency", "striking"]) {
          const rank = expected.runes?.[rune];
          if (rank == null) continue;
          const held = sys.runes?.[rune] ?? 0;
          if (held === rank) continue;
          if (held !== 0 || rank <= 0) { conflict = true; break; }
          patch[`system.runes.${rune}`] = rank;
        }
        if (conflict) { report(row.name, "existing rune ranks differ; GM edits preserved"); continue; }
      }
      if (!Object.keys(patch).length) continue;
      // Source lookup can yield control. Refuse to update a moved, consumed, edited
      // or replaced item; don't apply any quantity/uses.value fields even on success.
      const current = contents(actor.items).find(doc => (doc.id ?? doc._id) === id);
      if (!verifiedLootActor(actor, candidate) || contents(actor.items).filter(doc => matching(row, doc)).length !== 1 ||
          !current || !owned(current) || snapshot(current) !== before || typeof current.update !== "function") {
        report(row.name, "inventory changed during repair or update unavailable; left unchanged");
        continue;
      }
      patch[`flags.${FLAG_SCOPE}.lootRepairVersion`] = 1;
      await current.update(patch);
      repaired += 1;
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: `Loot migration ${row.name}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return repaired;
}

// Only recognized built-in defaults are eligible for an artwork-only repair.
function defaultLootArt(src) {
  return !src || ["icons/svg/chest.svg", "icons/svg/mystery-man.svg", "icons/svg/item-bag.svg", "icons/svg/bag.svg"].includes(src);
}

function stagedLootArt(candidate, env) {
  const src = foundryImageSrc(env.stagedPathFor?.(candidate.id));
  return typeof src === "string" && src.startsWith("worlds/") && usableLocalImage(src) ? src : undefined;
}

async function repairLootPortrait(actor, candidate, env, results) {
  const src = stagedLootArt(candidate, env);
  if (!src || !verifiedLootActor(actor, candidate) || typeof actor.update !== "function") return;
  const patch = {};
  if (defaultLootArt(actor.img)) patch.img = src;
  if (defaultLootArt(actor.prototypeToken?.texture?.src)) patch["prototypeToken.texture.src"] = src;
  if (!Object.keys(patch).length) return;
  try { await updateActor(actor, patch); }
  catch (err) { results.errors.push({ candidateId: candidate.id, message: "Loot art update failed: " + (err instanceof Error ? err.message : String(err)) }); }
}

async function upsertLootActor(candidate, env, results, folderId) {
  const { game, Actor } = env;
  const loot = contents(game?.actors).filter((actor) => actor?.type === "loot" || actor?.flags?.[FLAG_SCOPE]?.kind === "treasure-loot");
  const matches = loot.filter(actor => findDocumentByUpsertKey([actor], candidate));
  if (matches.length > 1) {
    results.skipped.push({ candidateId: candidate.id, reason: "Multiple existing loot actors match this artifact; no repair or replacement." });
    return null;
  }
  const existing = matches[0];
  if (existing) {
    // Never adopt a different module's actor or manufacture provenance from an ID match.
    if (!verifiedLootActor(existing, candidate)) {
      results.skipped.push({ candidateId: candidate.id, reason: "Existing loot actor provenance not verified; no repair, refiling or replacement." });
      return null;
    }
    await repairLootPortrait(existing, candidate, env, results);
    let initializedShopItems = 0;
    const existingFlags = existing.flags?.[FLAG_SCOPE] ?? {};
    const isShop = candidate.provenance?.kind === "shop-loot";
    // An empty shop is restocked even if an earlier publish marked it initialized
    // and then saved no items. A shop that already has inventory is left alone.
    if (isShop && !contents(existing.items).length && candidate.loot?.items?.length) {
      initializedShopItems = await embedLootItems(existing, candidate, env, results);
      if (initializedShopItems && typeof existing.update === "function") {
        await existing.update({ [`flags.${FLAG_SCOPE}.shopInventoryInitialized`]: true });
        assignPlain(existing, "flags", { ...(existing.flags ?? {}), [FLAG_SCOPE]: { ...existingFlags, shopInventoryInitialized: true } });
      }
    }
    let initializedLootItems = 0;
    const lootInitialized = existingFlags.lootInventoryInitialized === true;
    // A chest that was never fully imported is not a looted chest. Fill missing
    // lines once, including a partial first publish, then mark it initialized.
    if (!isShop && !lootInitialized && candidate.loot?.items?.length) {
      initializedLootItems = await embedMissingLootItems(existing, candidate, env, results);
      const present = contents(existing.items);
      const resolvedRows = (candidate.loot.items ?? []).filter((row) => !row?.unresolved);
      const complete = resolvedRows.length > 0 && resolvedRows.every((row) => lootRowPresent(row, present));
      if (complete && typeof existing.update === "function") {
        await existing.update({ [`flags.${FLAG_SCOPE}.lootInventoryInitialized`]: true });
        assignPlain(existing, "flags", { ...(existing.flags ?? {}), [FLAG_SCOPE]: { ...existingFlags, lootInventoryInitialized: true } });
      }
    }
    const repaired = initializedShopItems || initializedLootItems ? 0 : await migrateExistingLoot(existing, candidate, env, results);
    if (typeof existing.update === "function") {
      const sheetType = candidate.loot?.sheetType;
      if (isShop && (sheetType === "Merchant" || sheetType === "Loot")) {
        await existing.update({ "system.lootSheetType": sheetType });
      }
      const priorFlags = existing.flags?.[FLAG_SCOPE] ?? {};
      const merged = {
        ...priorFlags,
        ...(candidate.provenance ?? {}),
        ambaId: candidate.ambaId,
        ...(priorFlags.lootInventoryInitialized === true || existingFlags.lootInventoryInitialized === true
          ? { lootInventoryInitialized: true }
          : {}),
      };
      await existing.update({ [`flags.${FLAG_SCOPE}`]: merged });
      assignPlain(existing, "flags", { ...(existing.flags ?? {}), [FLAG_SCOPE]: merged });
      const description = lootDescriptionHtml(candidate);
      if (description) await existing.update({ "system.details.description": description });
    }
    await fileActorInFolder(existing, folderId, { reclaim: true });
    results.actors.push({ id: existing.id, candidateId: candidate.id, action: "reused", type: "loot", ...(initializedShopItems || initializedLootItems ? { items: initializedShopItems || initializedLootItems } : {}), ...(repaired ? { repairedItems: repaired } : {}) });
    return existing;
  }
  if (typeof Actor?.create !== "function") throw new Error("Foundry Actor API is unavailable");
  const data = lootCreatePayload(candidate);
  const src = stagedLootArt(candidate, env);
  if (src) {
    data.img = src;
    data.prototypeToken = { ...data.prototypeToken, texture: { ...(data.prototypeToken?.texture ?? {}), src } };
  }
  if (folderId) withFiledFolder(data, folderId);
  const actor = await Actor.create(data);
  const historical = candidate.loot?.reviewExistingWorld && env.priorPublishedModule === true;
  const placed = historical ? 0 : await embedLootItems(actor, candidate, env, results);
  if (typeof actor.update === "function") {
    const description = lootDescriptionHtml(candidate);
    if (description) await actor.update({ "system.details.description": description });
  }
  if (placed && candidate.provenance?.kind === "shop-loot" && typeof actor.update === "function") {
    await actor.update({ [`flags.${FLAG_SCOPE}.shopInventoryInitialized`]: true });
  }
  // Mark a seeded chest, and a historical chest left empty on purpose, so a later
  // empty inventory is treated as awarded rather than never imported.
  if ((placed || historical) && typeof actor.update === "function") {
    await actor.update({ [`flags.${FLAG_SCOPE}.lootInventoryInitialized`]: true });
    assignPlain(actor, "flags", {
      ...(actor.flags ?? {}),
      [FLAG_SCOPE]: { ...(actor.flags?.[FLAG_SCOPE] ?? {}), lootInventoryInitialized: true },
    });
  }
  if (historical) results.skipped.push({ candidateId: candidate.id, reason: "Newly structured historical reward in a previously published module; actor created empty. Verify prior awards before manual recovery." });
  await fileActorInFolder(actor, folderId);
  results.actors.push({ id: actor.id, candidateId: candidate.id, action: "created", type: "loot", items: placed });
  return actor;
}

/**
 * One hidden token for a loot actor, on the encounter pin itself (enemy tokens ring the pin
 * one square out) or at its gathered position. Never tagged with encounterId, so it is never
 * added to a combat. An existing loot token is left where the GM put it.
 */
async function placeLootToken(scene, actor, candidate, env, results) {
  const tokenKey = `${candidate.provenance?.artifactId ?? candidate.ambaId}:0`;
  const tokenId = `${candidate.id}:token`;
  const existingToken = contents(scene.tokens).find((token) => tokenKeyOf(token?.flags?.[FLAG_SCOPE]) === tokenKey)
    ?? contents(scene.tokens).find((token) => isUntaggedEmbedded(token) && token.actorId === actor.id);
  if (existingToken) {
    if (isUntaggedEmbedded(existingToken) && typeof existingToken.update === "function") {
      const restored = {
        ...(candidate.provenance ?? {}),
        kind: "loot-token",
        ambaId: candidate.ambaId,
        copy: 0,
        tokenKey,
      };
      await existingToken.update({ [`flags.${FLAG_SCOPE}`]: restored });
      existingToken.flags = { ...(existingToken.flags ?? {}), [FLAG_SCOPE]: restored };
    }
    const flags = existingToken.flags?.[FLAG_SCOPE];
    const src = stagedLootArt(candidate, env);
    // Never infer ownership from the token key alone. Change texture only, not
    // inventory, visibility, placement, actor link or combat participation.
    if (src && verifiedLootActor(actor, candidate) && flags?.origin === "amba" &&
        flags.moduleId === candidate.provenance?.moduleId && flags.kind === "loot-token" &&
        (flags.artifactId ?? flags.ambaId) === (candidate.provenance?.artifactId ?? candidate.ambaId) &&
        existingToken.actorId === actor.id && defaultLootArt(existingToken.texture?.src) &&
        typeof existingToken.update === "function") {
      try { await existingToken.update({ "texture.src": src }); }
      catch (err) { results.errors.push({ candidateId: tokenId, message: "Loot token art update failed: " + (err instanceof Error ? err.message : String(err)) }); }
    }
    results.skipped.push({ candidateId: tokenId, reason: "loot token already on scene" });
    return;
  }
  const pos = lootTokenPosition(candidate, scene, env);
  if (!pos) {
    results.skipped.push({ candidateId: tokenId, reason: "no saved position and no pin for this encounter on the scene map; the loot actor stays in its folder" });
    return;
  }
  const flags = {
    [FLAG_SCOPE]: {
      ...(candidate.provenance ?? {}),
      kind: "loot-token",
      ambaId: candidate.ambaId,
      copy: 0,
      tokenKey,
    },
  };
  const tokenData = tokenCreateData(actor, { ...pos, flags });
  delete tokenData.flags?.[FLAG_SCOPE]?.encounterId;
  tokenData.hidden = true;
  tokenData.name = actor.name ?? candidate.title;
  const current = foundryImageSrc(tokenData.texture?.src) ?? foundryImageSrc(actor.img);
  const src = (defaultLootArt(current) ? stagedLootArt(candidate, env) : undefined) ?? current ?? "icons/svg/chest.svg";
  tokenData.texture = { ...(tokenData.texture ?? {}), src };
  await createMissingTokens(scene, [tokenData], {
    report: (token) => results.tokens.push({ id: token.id, candidateId: tokenId }),
    fail: (_row, message) => results.errors.push({ candidateId: tokenId, message }),
  });
}

/** Saved position, else the pin center, else the map center on a map with no pins. */
export function lootTokenPosition(candidate, scene, env = {}) {
  const hooked = env.tokenPosition?.(candidate, 0, 0, scene);
  if (hooked) return hooked;
  const cell = scene?.grid?.size ?? DEFAULT_SCENE.cellSize;
  const saved = candidate?.savedPositions?.["0"];
  const anchor = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
    ? saved
    : candidate?.tokenAnchor && Number.isFinite(candidate.tokenAnchor.x) && Number.isFinite(candidate.tokenAnchor.y)
      ? candidate.tokenAnchor
      : candidate?.allowUnanchoredTokens === false ? null : { x: 0.5, y: 0.5 };
  if (!anchor) return null;
  const center = sceneCanvasPoint(scene, anchor.x, anchor.y);
  return {
    x: Math.round(center.x - cell / 2),
    y: Math.round(center.y - cell / 2),
    ...(saved && Number.isFinite(saved.elevation) ? { elevation: saved.elevation } : {}),
    ...(saved && Number.isFinite(saved.rotation) ? { rotation: saved.rotation } : {}),
  };
}

// New tokens snapshot the exact texture assigned by the Bridge. For old
// tokens, accept only the canonical world/module/artifact/copy letter filename.
export function unchangedGeneratedLetter(token, candidate, copy, env) {
  const f = token?.flags?.[FLAG_SCOPE];
  const src = token?.texture?.src;
  const moduleId = candidate?.provenance?.moduleId;
  const artifactId = candidate?.provenance?.artifactId ?? candidate?.ambaId;
  if (!src || !moduleId || !artifactId || f?.origin !== "amba" ||
      f.moduleId !== moduleId || f.kind !== "creature-token" ||
      (f.artifactId ?? f.ambaId) !== artifactId || tokenKeyOf(f) !== `${artifactId}:${copy}` ||
      f.tokenSource !== "letter") return false;
  const world = safeDataSegment(env.game?.world?.id, "world");
  const module = safeDataSegment(env.moduleId ?? env.game?.world?.id, "module");
  const prefix = `worlds/${world}/amba/${module}/tokens/${candidate.ambaId}-`;
  if (!src.startsWith(prefix)) return false;
  const suffix = src.slice(prefix.length);
  if (!/^[A-Za-z0-9]+-\d+\.svg$/.test(suffix) || !suffix.endsWith(`-${copy + 1}.svg`)) return false;
  return f.generatedLetterSrc == null || f.generatedLetterSrc === src;
}

async function placeTokens(scene, actor, candidate, env, results, indexRef) {
  rehydratePrototypeToken(actor);
  const tokenCandidate = { ...candidate, id: `${candidate.id}:token`, provenance: { ...candidate.provenance, kind: "creature-token" } };
  const explicitToken = env.manifest?.candidates?.find((row) => row.id === tokenCandidate.id);
  if (explicitToken && !ACTIVE(explicitToken)) {
    results.skipped.push({ candidateId: tokenCandidate.id, reason: explicitToken.reason || "Token excluded by manifest" });
    return;
  }
  // Older jobs may lack the explicit flag. On a linked-pin map, don't invent
  // a center placement for another encounter when its pin is missing.
  if (candidate.allowUnanchoredTokens == null) {
    const linkedPin = env.manifest?.candidates?.some((row) =>
      row.kind === "map-pin" && row.sceneId === candidate.sceneId && row.pin?.containerId);
    const existingPin = contents(scene.notes).some((note) => note.flags?.[FLAG_SCOPE]?.encounterId);
    if (linkedPin || existingPin) candidate = { ...candidate, allowUnanchoredTokens: false };
  }
  const existingTokens = contents(scene.tokens);
  const count = Math.max(1, Number(candidate.quantity ?? 1) || 1);
  const clusterSlots = indexRef.clusterSlots ?? (indexRef.clusterSlots = new Map());
  const size = Number(actor.prototypeToken?.width) || 1;
  const tokenPrefix = `${candidate.provenance?.artifactId ?? candidate.ambaId}:`;
  const existingCopies = new Map();
  // Identify only AMBA-managed copies of this monster. Do not match an unrelated
  // GM token merely because it happens to share the imported Actor.
  for (const token of existingTokens) {
    const flags = token?.flags?.[FLAG_SCOPE];
    if (!flags || (flags.moduleId && flags.moduleId !== candidate.provenance?.moduleId)) continue;
    const key = tokenKeyOf(flags);
    const sameArtifact =
      (Boolean(candidate.provenance?.artifactId) && flags.artifactId === candidate.provenance.artifactId) ||
      (Boolean(candidate.ambaId) && flags.ambaId === candidate.ambaId);
    const copy = key?.startsWith(tokenPrefix)
      ? Number(key.slice(tokenPrefix.length))
      : sameArtifact && Number.isInteger(flags.copy)
        ? flags.copy
        : sameArtifact ? 0 : NaN;
    if (Number.isInteger(copy) && copy >= 0 && !existingCopies.has(copy)) existingCopies.set(copy, token);
  }
  // Foundry v14 can drop Token flags the same way it drops journal page flags.
  // Adopt untagged tokens of this actor only when no flagged copy was found.
  if (!existingCopies.size) {
    const untagged = existingTokens.filter((token) => isUntaggedEmbedded(token) && token.actorId === actor.id);
    untagged.forEach((token, index) => {
      if (index < count) existingCopies.set(index, token);
    });
  }
  const surplus = [...existingCopies.keys()].filter((copy) => copy >= count);
  if (surplus.length) {
    results.skipped.push({
      candidateId: tokenCandidate.id,
      reason: `${surplus.length} surplus AMBA token(s) retained after quantity reduction; review before deleting GM-placed tokens`,
    });
  }
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    if (existingCopies.has(i)) {
      const token = existingCopies.get(i);
      if (isUntaggedEmbedded(token) && typeof token.update === "function") {
        const encounterId = candidate.tokenAnchor?.containerId ?? candidate.provenance?.containerId;
        const restored = {
          ...(tokenCandidate.provenance ?? {}),
          ambaId: candidate.ambaId,
          copy: i,
          tokenKey: `${candidate.provenance?.artifactId ?? candidate.ambaId}:${i}`,
          ...(encounterId ? { encounterId } : {}),
        };
        await token.update({ [`flags.${FLAG_SCOPE}`]: restored });
        token.flags = { ...(token.flags ?? {}), [FLAG_SCOPE]: restored };
      }
      const artSrc = localTokenImage(env.stagedPathFor?.(candidate.id)) ?? localTokenImage(actor.prototypeToken?.texture?.src);
      const currentSrc = token.texture?.src;
      const defaultTexture = !currentSrc || /(?:^|\/)(?:mystery-man|npc|hazard)\.svg$/i.test(String(currentSrc).split("?")[0]);
      const hazardHasArt = candidate.kind === "hazard" && artSrc && !isDefaultPortrait(artSrc);
      // Only repair a generated letter that is still the actual Bridge texture.
      const generated = unchangedGeneratedLetter(token, candidate, i, env);
      const verified = token.actorId === actor.id && token.flags?.[FLAG_SCOPE]?.origin === "amba" &&
        token.flags?.[FLAG_SCOPE]?.moduleId === candidate.provenance?.moduleId &&
        tokenKeyOf(token.flags?.[FLAG_SCOPE]) === `${candidate.provenance?.artifactId ?? candidate.ambaId}:${i}`;
      if (verified && (env.makeTokenArt === true || hazardHasArt) && artSrc && !isDefaultPortrait(artSrc) && artSrc !== currentSrc &&
          !/\.svg(?:$|[?#])/i.test(artSrc) && (defaultTexture || generated) && typeof token.update === "function") {
        await token.update({ "texture.src": artSrc, [`flags.${FLAG_SCOPE}.tokenSource`]: "art" });
      }
      // Reserve its former pin-cluster slot so new copies do not pile on top.
      if (candidate.tokenAnchor && !candidate.savedPositions?.[String(i)]) {
        const anchor = candidate.tokenAnchor.containerId;
        clusterSlots.set(anchor, (clusterSlots.get(anchor) ?? 0) + 1);
      }
      continue;
    }
    const pos = resolveTokenPosition(candidate, i, scene, env, clusterSlots, size);
    if (!pos) {
      results.skipped.push({
        candidateId: `${tokenCandidate.id}:${i}`,
        reason: "no saved position and no pin for this encounter on the scene map; the actor stays in its folder",
      });
      continue;
    }
    indexRef.value += 1;
    // Tokens start hidden; "Start encounter" reveals them by encounterId. tokenKey is the
    // unique key gathered positions are matched by: monster artifact id + copy index.
    const encounterId = candidate.tokenAnchor?.containerId ?? candidate.provenance?.containerId;
    const tokenKey = `${candidate.provenance?.artifactId ?? candidate.ambaId}:${i}`;
    const flags = {
      [FLAG_SCOPE]: {
        ...(tokenCandidate.provenance ?? {}),
        ambaId: candidate.ambaId,
        copy: i,
        tokenKey,
        ...(encounterId ? { encounterId } : {}),
      },
    };
    const placement = {
      x: pos.x,
      y: pos.y,
      ...(pos.elevation !== undefined ? { elevation: pos.elevation } : {}),
      ...(pos.rotation !== undefined ? { rotation: pos.rotation } : {}),
    };
    let tokenData = tokenCreateData(actor, { ...placement, flags });
    if (typeof actor.getTokenDocument === "function" && typeof actor.prototypeToken?.toObject === "function") {
      try {
        const doc = await actor.getTokenDocument({ ...placement, flags });
        const fromDoc = typeof doc?.toObject === "function" ? doc.toObject() : doc;
        if (fromDoc && typeof fromDoc === "object") tokenData = fromDoc;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("toObject is not a function")) throw err;
      }
    }
    tokenData.hidden = true;
    const baseName = stripEncounterCountFromName(tokenData.name ?? actor.name) || creatureActorName(candidate);
    tokenData.name = count > 1 ? `${baseName} ${i + 1}` : baseName;
    // Explicit letter mode must not silently select portrait art.
    const selected = await chooseTokenImage({
      mode: env.makeTokenArt,
      preferArt: candidate.kind === "hazard",
      art: [env.stagedPathFor?.(candidate.id), actor.prototypeToken?.texture?.src, actor.img, tokenData.texture?.src],
      uploadLetter: async () => {
        const info = env.tokenLabels?.get(candidate.id) ?? { base: "M", color: TOKEN_COLORS[0] };
        const label = numberedLabel(info.base, i, count);
        const svg = monsterTokenSvg({ label, name: candidate.title, color: info.color, fontSize: labelFontSize(label) });
        return uploadDataFile(env, "tokens", `${candidate.ambaId}-${info.base}-${i + 1}.svg`, new TextEncoder().encode(svg), "image/svg+xml");
      },
      warn: (message) => results.skipped.push({ candidateId: `${tokenCandidate.id}:${i}`, reason: message }),
    });
    tokenData.texture = { ...(tokenData.texture ?? {}), src: selected.src };
    tokenData.flags = { ...(tokenData.flags ?? {}), [FLAG_SCOPE]: { ...flags[FLAG_SCOPE], ...tokenData.flags?.[FLAG_SCOPE], tokenSource: selected.source, ...(selected.source === "letter" ? { generatedLetterSrc: selected.src } : {}) } };
    rows.push(tokenData);
  }
  if (!rows.length) return;
  await createMissingTokens(scene, rows, {
    report: token => results.tokens.push({ id: token.id, candidateId: tokenCandidate.id }),
    fail: (row, message) => results.errors.push({ candidateId: `${tokenCandidate.id}:${row.flags?.[FLAG_SCOPE]?.copy ?? "unknown"}`, message }),
  });
}

/**
 * Optional PC tokens when the table is not using WGUI. Actorless, friendly, along the top of the scene.
 */
export async function placePcToken(scene, candidate, env, results, pcIndexRef) {
  const tokenCandidate = { ...candidate, id: `${candidate.id}:pc-token`, provenance: { ...candidate.provenance, kind: "pc-token" } };
  if (tokenAlreadyPublished(contents(scene.tokens), tokenCandidate)) {
    results.skipped.push({ candidateId: tokenCandidate.id, reason: "PC token already on scene" });
    return;
  }
  const index = pcIndexRef.value;
  pcIndexRef.value += 1;
  const color = TOKEN_COLORS[index % TOKEN_COLORS.length];
  let src = null;
  let source = "letter";
  const portrait = candidate.media?.role === "token" ? candidate.media.url : null;
  if (portrait && !/^https?:/i.test(portrait) && foundryTokenSrc(portrait)) {
    src = portrait;
    source = "portrait";
  } else {
    const svg = letterTokenSvg({ label: firstLetterLabel(candidate.title), name: candidate.title, color });
    src = await uploadDataFile(env, "tokens", `${candidate.ambaId}-pc.svg`, new TextEncoder().encode(svg), "image/svg+xml");
  }
  const pos = pcTokenPosition(index, scene.grid?.size ?? DEFAULT_SCENE.cellSize);
  const row = {
    name: candidate.title,
    actorId: null,
    actorLink: false,
    x: pos.x,
    y: pos.y,
    disposition: 1,
    displayName: 30,
    flags: { [FLAG_SCOPE]: { ...(tokenCandidate.provenance ?? {}), ambaId: candidate.ambaId, tokenSource: source, color } },
    ...(src ? { texture: { src } } : {}),
  };
  const created = await scene.createEmbeddedDocuments("Token", [row]);
  for (const token of created ?? []) results.tokens.push({ id: token.id, candidateId: tokenCandidate.id });
}

export function narrationPagesByContainer(manifest) {
  const groups = new Map();
  for (const candidate of manifest?.candidates ?? []) {
    if (candidate.kind !== "narrative") continue;
    if (candidate.status === "skipped-by-selection" || candidate.status === "unsupported") continue;
    const containerId = candidate.provenance?.containerId;
    if (!containerId) continue;
    const text = typeof candidate.journalHtml === "string" ? candidate.journalHtml.trim() : "";
    if (!text) continue;
    const list = groups.get(containerId) ?? [];
    if (candidate.journalPages?.length) {
      for (const page of expandJournalPages(candidate.journalPages)) {
        list.push({ ...page, ambaId: candidate.ambaId || candidate.id });
      }
      groups.set(containerId, list);
      continue;
    }
    const format = journalContentFormat(text);
    const pageName = trimmedName(candidate.title) || "Narration";
    const source = sourceNeedsJournalGmSplit(text) && format === "markdown"
      ? buildFoundryJournalText(text, "markdown", pageName).content
      : text;
    const split = splitGmHtml(source);
    if (split.player || !split.gm) {
      list.push({
        ambaId: candidate.ambaId || candidate.id,
        name: pageName,
        type: "text",
        text: split.player,
        format: split.gm && format === "markdown" ? "html" : journalContentFormat(split.player),
      });
    }
    if (split.gm) {
      list.push({
        ambaId: `${candidate.ambaId || candidate.id}:gm`,
        name: `${pageName} (GM)`,
        type: "text",
        text: split.gm,
        format: "html",
        gmOnly: true,
      });
    }
    groups.set(containerId, list);
  }
  for (const candidate of manifest?.candidates ?? []) {
    if (candidate.kind !== "background-art") continue;
    if (candidate.status === "skipped-by-selection" || candidate.status === "unsupported") continue;
    const containerId = candidate.provenance?.containerId;
    const images = (candidate.journalPages ?? []).filter((row) => row?.type === "image" && row.src);
    const list = containerId ? groups.get(containerId) : undefined;
    if (!images.length || !list?.length) continue;
    const host = list.find((row) => String(row.name ?? "").trim().toLowerCase() === "main") ?? list[list.length - 1];
    for (const page of images) {
      const name = typeof page.name === "string" && page.name.trim() ? page.name.trim() : "Art";
      const sourceId = typeof page.sourceId === "string" ? page.sourceId : "";
      const already = list.some((row) => row.type === "image" && (
        (sourceId && row.sourceId === sourceId) ||
        row.src === page.src ||
        (name === "Art" && row.name === "Art")
      ));
      if (already) continue;
      list.push({ ...page, name, ambaId: host.ambaId });
    }
  }
  for (const [containerId, list] of groups) groups.set(containerId, uniqueJournalPages(list));
  return groups;
}

function journalPageTextKey(page) {
  const text = page?.text;
  if (typeof text === "string") return text;
  if (text && typeof text === "object") return `${text.format ?? ""}:${text.content ?? ""}`;
  return "";
}

function journalPagePlainText(page) {
  const text = page?.text;
  if (typeof text === "string") return text;
  if (text && typeof text === "object") return String(text.content ?? text.markdown ?? "");
  return typeof page?.src === "string" ? page.src : "";
}

function isUntaggedJournalPage(page) {
  const flags = page?.flags?.[FLAG_SCOPE];
  return !flags?.source && !flags?.pageKey && !Object.keys(page?.flags ?? {}).length;
}

function isUntaggedEmbedded(doc) {
  return !doc?.flags?.[FLAG_SCOPE] && !Object.keys(doc?.flags ?? {}).length;
}

function journalPagesAlreadyMatch(live, pageData) {
  if (live.length !== pageData.length) return false;
  return live.every((page, index) => {
    const next = pageData[index];
    return (page?.name ?? "") === (next?.name ?? "")
      && (page?.type ?? "text") === (next?.type ?? "text")
      && (typeof page?.src === "string" ? page.src : "") === (typeof next?.src === "string" ? next.src : "")
      && journalPageTextKey(page) === journalPageTextKey(next);
  });
}

// Foundry v14 requires a full system replacement when a Document's type changes.
// Core journal page types have no AMBA-supplied system data; never carry the
// previous type's model into the new one.
function journalPageTypePatch(existing, data) {
  if (!data.type || (existing.type ?? "text") === data.type) return data;
  const coreTypes = new Set(["text", "image", "pdf", "video"]);
  if (!coreTypes.has(existing.type ?? "text") || !coreTypes.has(data.type)) {
    throw new Error("Journal page type changed from or to a system-defined type; review before replacing");
  }
  if (typeof globalThis._replace === "function") return { ...data, system: globalThis._replace({}) };
  const operator = globalThis.foundry?.data?.operators?.ForcedReplacement;
  if (typeof operator?.create === "function") return { ...data, system: operator.create({}) };
  throw new Error("Foundry v14 ForcedReplacement operator is unavailable for journal page type change");
}

// Do not send a raw pages array through the parent update when the embedded
// API is available: Foundry may merge/retype pages before reconciliation.
function journalParentPages(entry, pages) {
  return typeof entry.updateEmbeddedDocuments === "function" ||
    (typeof entry.deleteEmbeddedDocuments === "function" && typeof entry.createEmbeddedDocuments === "function")
    ? {} : { pages };
}

async function writeJournalPages(entry, pageData) {
  const live = entry?.pages?.contents ?? (Array.isArray(entry?.pages) ? entry.pages : []);
  // A matching page count is not a matching image. Foundry v14 can keep the list from
  // create/update and drop src, so an Art page would stay on a missing /uploads path.
  if (journalPagesAlreadyMatch(live, pageData)) return;
  const ids = live.map((page) => page?.id ?? page?._id).filter(Boolean);
  if (ids.length === live.length && ids.length === pageData.length && typeof entry.updateEmbeddedDocuments === "function") {
    // Reserve matching identities first, so an inserted/reordered Art page
    // cannot turn a Main text page into an image merely because its index moved.
    const remaining = new Set(live);
    const matches = pageData.map((data) => {
      const key = data.flags?.[FLAG_SCOPE]?.pageKey;
      const match = [...remaining].find(page =>
        (page.type ?? "text") === (data.type ?? "text") &&
        (key ? page.flags?.[FLAG_SCOPE]?.pageKey === key : page.name === data.name));
      if (match) remaining.delete(match);
      return match;
    });
    for (const [index, data] of pageData.entries()) {
      if (matches[index]) continue;
      const match = [...remaining].find(page => page.name === data.name) ??
        [...remaining].find(page => (page.type ?? "text") === (data.type ?? "text")) ??
        [...remaining][0];
      remaining.delete(match);
      matches[index] = match;
    }
    await entry.updateEmbeddedDocuments("JournalEntryPage", pageData.map((data, index) => {
      const page = matches[index];
      return { ...journalPageTypePatch(page, data), _id: page.id ?? page._id, sort: index * 100000 };
    }));
    return;
  }
  if (live.length > 0 && typeof entry.deleteEmbeddedDocuments === "function" && ids.length) {
    await entry.deleteEmbeddedDocuments("JournalEntryPage", ids);
  }
  const after = entry?.pages?.size ?? (Array.isArray(entry?.pages) ? entry.pages.length : 0);
  if (pageData.length && !after && typeof entry.createEmbeddedDocuments === "function") {
    await entry.createEmbeddedDocuments("JournalEntryPage", pageData);
  }
}

// AMBA-managed journals must update existing pages without replacing unrelated
// GM-authored pages. Foundry v14 can drop JournalEntryPage flags, so republish
// also adopts untagged pages by name and retires leftover copies of that same
// AMBA text. A same-name page with different GM notes stays. Full API is
// available in supported Foundry v14.
export async function reconcileManagedJournalPages(entry, incoming, sourceId, privatePages = false) {
  if (!entry?.updateEmbeddedDocuments || !entry?.createEmbeddedDocuments || !entry?.deleteEmbeddedDocuments) return false;
  const live = contents(entry.pages);
  const remaining = new Set(live);
  const updates = [], creates = [];
  const adoptedText = new Map();
  const incomingText = new Map();
  for (const data of incoming) {
    const name = data.name ?? "";
    const texts = incomingText.get(name) ?? new Set();
    texts.add(journalPagePlainText(data));
    incomingText.set(name, texts);
  }
  for (const [index, data] of incoming.entries()) {
    const key = data.flags?.[FLAG_SCOPE]?.pageKey;
    const owned = [...remaining].filter(page => {
      const flags = page.flags?.[FLAG_SCOPE];
      return flags?.source === sourceId && flags.pageKey === key;
    });
    const legacy = [...remaining].filter(page =>
      isUntaggedJournalPage(page) && page.name === data.name &&
      (page.type ?? "text") === (data.type ?? "text"));
    const incomingPlain = journalPagePlainText(data);
    const match = owned.length === 1 ? owned[0]
      : !owned.length && legacy.length
        ? (legacy.find(page => journalPagePlainText(page) === incomingPlain) ?? legacy[0])
        : null;
    const sort = index * 100000;
    if (match) {
      remaining.delete(match);
      const id = match.id ?? match._id;
      if (!id) throw new Error("Managed journal page has no document ID");
      const previous = adoptedText.get(data.name ?? "") ?? new Set();
      previous.add(journalPagePlainText(match));
      adoptedText.set(data.name ?? "", previous);
      updates.push({ ...journalPageTypePatch(match, data), _id: id, sort,
        ...(privatePages ? { ownership: privateBookOwnership(match) } : {}) });
    } else {
      creates.push({ ...data, sort, ...(privatePages ? { ownership: { default: 0 } } : {}) });
    }
  }
  const retired = [];
  for (const page of remaining) {
    const flags = page.flags?.[FLAG_SCOPE];
    const id = page.id ?? page._id;
    if (!id) throw new Error("Existing journal page has no document ID");
    const name = page.name ?? "";
    const plain = journalPagePlainText(page);
    const duplicateCopy = isUntaggedJournalPage(page) && incomingText.has(name) &&
      (adoptedText.get(name)?.has(plain) || incomingText.get(name)?.has(plain));
    if (flags?.source === sourceId || isEmptyLegacyJournalPlaceholder(page) || duplicateCopy) retired.push(id);
    else if (privatePages) updates.push({ _id: id, ownership: privateBookOwnership(page) });
  }
  if (updates.length) await entry.updateEmbeddedDocuments("JournalEntryPage", updates);
  if (creates.length) await entry.createEmbeddedDocuments("JournalEntryPage", creates);
  if (retired.length) await entry.deleteEmbeddedDocuments("JournalEntryPage", retired);
  return true;
}

function privateBookOwnership(document) {
  return { ...Object.fromEntries(Object.keys(document?.ownership ?? {}).map(id => [id, 0])), default: 0 };
}

// Reconcile AMBA-owned pages by stable source key, and adopt untagged pages
// when Foundry v14 dropped JournalEntryPage flags. Never recreate or delete
// foreign pages: keep their IDs, flags, media and custom metadata.
async function reconcileAdventureBookPages(entry, incoming, sourceId) {
  if (!entry?.updateEmbeddedDocuments || !entry?.createEmbeddedDocuments || !entry?.deleteEmbeddedDocuments) {
    throw new Error("Adventure Book page API unavailable");
  }
  await reconcileManagedJournalPages(entry, incoming, sourceId, true);
}

function bookLink(entry, label) {
  return entry?.id ? `@UUID[JournalEntry.${entry.id}]{${label}}` : label;
}

/** Public Foundry enricher syntax. Label braces and brackets would break the link. */
export function foundryUuidLink(documentName, doc, label) {
  const id = doc?.id ?? doc?._id;
  if (!id) return "";
  const safe = String(label ?? documentName).replace(/[[\]{}]/g, "").trim() || documentName;
  return `@UUID[${documentName}.${id}]{${safe}}`;
}

/**
 * Links for one AMBA area, using documents this world already holds.
 * Scene maps match containerId + kind map. Pin journals match the pinned container id.
 * Actors and items match the container that owned them.
 */
export function adventureBookWorldMarkup(containerId, game) {
  const owned = (collection) => contents(collection).filter((doc) => doc?.flags?.[FLAG_SCOPE]?.origin === "amba");
  const flag = (doc) => doc.flags[FLAG_SCOPE];
  const nameOf = (doc, fallback) => (typeof doc?.name === "string" && doc.name.trim()) || fallback;
  const scenes = owned(game?.scenes).filter((doc) => flag(doc).containerId === containerId && flag(doc).kind === "map");
  const journals = owned(game?.journal).filter((doc) => flag(doc).kind === "map-pin-journal" && flag(doc).ambaId === containerId);
  const actors = owned(game?.actors).filter((doc) => flag(doc).containerId === containerId);
  const items = owned(game?.items).filter((doc) => flag(doc).containerId === containerId);
  const links = [
    ...scenes.map((doc) => foundryUuidLink("Scene", doc, nameOf(doc, "Scene"))),
    ...journals.map((doc) => foundryUuidLink("JournalEntry", doc, "Read-aloud")),
    ...actors.map((doc) => foundryUuidLink("Actor", doc, nameOf(doc, "Actor"))),
    ...items.map((doc) => foundryUuidLink("Item", doc, nameOf(doc, "Item"))),
  ].filter(Boolean);
  return links.length ? links.join(" &middot; ") : "<em>Not included in this publish.</em>";
}

function storedPageText(page) {
  if (typeof page?.text === "string") return page.text;
  if (typeof page?.text?.content === "string") return page.text.content;
  return "";
}

/** Replace area placeholders after scenes, journals, actors, and items exist. */
async function linkAdventureBookToWorld(entries, game) {
  for (const entry of entries) {
    if (!entry?.updateEmbeddedDocuments) continue;
    const updates = [];
    for (const page of contents(entry.pages)) {
      const text = storedPageText(page);
      if (!text.includes("[[AMBA_WORLD:")) continue;
      const next = text.replace(/\[\[AMBA_WORLD:([^\]|]+)\]\]/g, (_match, id) => adventureBookWorldMarkup(id, game));
      if (next === text) continue;
      const id = page.id ?? page._id;
      if (!id) continue;
      updates.push(typeof page.text === "string" ? { _id: id, text: next } : { _id: id, text: { ...page.text, content: next } });
    }
    if (updates.length) await entry.updateEmbeddedDocuments("JournalEntryPage", updates);
  }
}

function resolveAdventureBookLinks(page, links) {
  if (page?.type !== "text") return page;
  const text = typeof page.text === "string" ? page.text : page?.text?.content ?? "";
  const replaced = text
    .replace(/\[\[AMBA_BOOK_INDEX\]\]/g, bookLink(links.index, "Adventure Index"))
    .replace(/\[\[AMBA_BOOK_(?:ACT|PREVIOUS|NEXT):([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, actId, label) =>
      bookLink(links.acts.get(actId), label || (String(_match).includes("PREVIOUS") ? "Previous Act" : String(_match).includes("NEXT") ? "Next Act" : "Act"))
    );
  return { ...page, text: replaced };
}

async function upsertAdventureBook(candidate, env, results, links, record = true, knownEntry) {
  const existing = knownEntry ?? findDocumentByUpsertKey(contents(env.game?.journal), candidate);
  const journalFolderId = env.manifest && Array.isArray(candidate.folderPath) && candidate.folderPath.length
    ? (await folderForPath(env, "JournalEntry", env.manifest, candidate.folderPath))?.id
    : undefined;
  const pages = (await Promise.all((candidate.journalPages ?? []).map((page) => stampJournalPage(resolveAdventureBookLinks(page, links), candidate, env)))).filter(Boolean);
  const privateOwnership = privateBookOwnership(existing);
  if (existing) {
    const flags = { ...(existing.flags ?? {}), [FLAG_SCOPE]: { ...(existing.flags?.[FLAG_SCOPE] ?? {}), ...candidate.provenance, ambaId: candidate.ambaId } };
    await existing.update({ name: candidate.title, ownership: privateOwnership, flags, ...(journalFolderId ? { folder: journalFolderId } : {}) });
    await reconcileAdventureBookPages(existing, pages, candidate.ambaId);
    if (record) results.journals.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    return existing;
  }
  const entry = await env.JournalEntry.create(withFlags({
    name: candidate.title,
    pages: pages.map((page, index) => ({ ...page, sort: index * 100000, ownership: { default: 0 } })),
    ownership: { default: 0 },
    ...(journalFolderId ? { folder: journalFolderId } : {}),
  }, candidate));
  if (record) results.journals.push({ id: entry.id, candidateId: candidate.id, action: "created" });
  return entry;
}

async function retireDeletedAdventureBooks(candidate, env, results) {
  if (candidate.adventureBook?.role !== "index" || !Array.isArray(candidate.adventureBook.actIds)) return;
  const active = new Set(candidate.adventureBook.actIds);
  for (const entry of [...contents(env.game?.journal)]) {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    if (flags.kind !== "adventure-book-act" || flags.moduleId !== candidate.provenance?.moduleId || !flags.containerId || flags.ambaId !== `adventure-book:act:${flags.containerId}` || active.has(flags.containerId)) continue;
    const pages = entry?.pages?.contents ?? (Array.isArray(entry?.pages) ? entry.pages : []);
    const foreign = pages.filter((page) => page?.flags?.[FLAG_SCOPE]?.source !== flags.ambaId);
    if (!foreign.length && typeof entry.delete === "function") {
      await entry.delete();
      results.journals.push({ id: entry.id, candidateId: flags.ambaId, action: "deleted" });
      continue;
    }
    // Preserve GM-authored session notes in a private archive while removing
    // every stale AMBA-owned page from the retired act.
    const ownership = privateBookOwnership(entry);
    const archivedFlags = { ...(entry.flags ?? {}), [FLAG_SCOPE]: { ...flags, kind: "adventure-book-archive" } };
    await entry.update({ ownership });
    await reconcileAdventureBookPages(entry, [], flags.ambaId);
    await entry.update({ name: `${entry.name} (Archived)`, flags: archivedFlags });
    results.journals.push({ id: entry.id, candidateId: flags.ambaId, action: "archived" });
  }
}

function foundryJournalPage(page) {
  if (page?.type === "image" || page?.type === "pdf") {
    const src = typeof page.src === "string" ? page.src.trim() : "";
    if (!src) return null;
    // Foundry 14.371 rejects an image FilePath without an image extension; drop the page, not the journal.
    if (page.type === "image" && !foundryImageSrc(src)) return null;
    return { name: page.name || (page.type === "pdf" ? "PDF" : "Image"), type: page.type, src };
  }
  const raw = typeof page?.text === "string" ? page.text
    : page?.text?.format === 2 && typeof page.text.markdown === "string" ? page.text.markdown : page?.text?.content ?? "";
  const format =
    page?.format === "markdown" || page?.text?.format === 2 ? "markdown" : page?.format === "html" || page?.text?.format === 1 ? "html" : journalContentFormat(raw);
  const text = buildFoundryJournalText(raw, format, page?.name);
  return { name: page?.name || "Text", type: "text", text };
}

/** Name for a pin's journal: the linked room title when AMBA sent one, else the pin label. */
export function pinJournalName(candidate) {
  const linked = typeof candidate?.pin?.linkedTitle === "string" ? candidate.pin.linkedTitle.trim() : "";
  return linked || candidate?.title;
}

/** Same text as UNLINKED_MAP_PIN_REASON in src/shared/vttPublish/mapSceneEnvironment.ts (a test keeps them equal). */
export const UNLINKED_PIN_REASON =
  "Map pin is not linked to a child container (no unique area-code match). An empty root pin journal must not be created for it.";

/**
 * True when a pin that AMBA flagged as unlinked has no page content, so an empty root journal stub
 * must not be created for it (#314). Linked pins and pins with content are unaffected.
 */
export function pinNeedsNoStub(candidate) {
  if (candidate?.reason !== UNLINKED_PIN_REASON || candidate?.pin?.containerId) return false;
  const pages = Array.isArray(candidate?.journalPages) ? candidate.journalPages : [];
  return !pages.some((page) => page && (page.type === "image" || page.type === "pdf" ? Boolean(page.src) : String(page.text ?? "").trim().length > 0));
}

async function upsertPinJournal(candidate, env, results) {
  const pages = Array.isArray(candidate.journalPages) ? candidate.journalPages : [];
  // Pins share the map artifact id. Key the journal by the pinned container so each pin
  // owns one journal instead of every pin rewriting the first one.
  const journalKey = candidate.ambaId || candidate.id;
  const journalCandidate = {
    ...candidate,
    id: `${candidate.id}:journal`,
    ambaId: journalKey,
    foundryDocument: "JournalEntry",
    provenance: {
      ...(candidate.provenance ?? {}),
      artifactId: journalKey,
      sourceObjectId: journalKey,
      kind: "map-pin-journal",
    },
  };
  const existing = findDocumentByUpsertKey(contents(env.game?.journal).filter((entry) => entry?.flags?.[FLAG_SCOPE]?.kind !== "gm-journal"), journalCandidate);
  // Show the linked room's name (for example H1 - Entry Hall), not the parent-scoped S1-N label (#314).
  const journalName = fullerJournalTitle(pinJournalName(candidate), ...pages.map((page) => page?.name));
  const expanded = expandJournalPages(uniqueJournalPages(pages));
  let pageData = (await Promise.all(expanded.filter((page) => !page.gmOnly).map((page) => stampJournalPage(page, journalCandidate, env)))).filter(Boolean);
  let gmPages = (await Promise.all(expanded.filter((page) => page.gmOnly).map((page) => stampJournalPage(page, journalCandidate, env)))).filter(Boolean);
  // Short GM room reminder at the top of the room journal (#438).
  if (candidate.pin?.containerId || candidate.kind === "map-pin") {
    ({ playerPages: pageData, gmPages } = applyRoomReminder(pageData, gmPages, candidate, journalName));
  }
  const journalFolderId = env.manifest && Array.isArray(candidate.folderPath) && candidate.folderPath.length
    ? (await folderForPath(env, "JournalEntry", env.manifest, candidate.folderPath))?.id
    : undefined;
  if (existing) {
    const reconciled = await reconcileManagedJournalPages(existing, pageData, journalCandidate.ambaId);
    const fallback = reconciled ? [] : mergeForeignJournalPages(existing, pageData, journalCandidate.ambaId);
    if (typeof existing.update === "function") {
      await existing.update({ name: journalName, ...(reconciled ? {} : journalParentPages(existing, fallback)), ...(journalFolderId ? { folder: journalFolderId } : {}) });
    }
    if (!reconciled) await writeJournalPages(existing, fallback);
    results.journals.push({ id: existing.id, candidateId: journalCandidate.id, action: "updated" });
    await upsertGmOnlyJournal(journalCandidate, gmPages, env, results, journalFolderId);
    return existing;
  }
  // New pin journals are GM-only: players see the Note only after the GM shares the journal.
  // Ownership on an existing journal is left as the GM set it.
  const entry = await env.JournalEntry.create(
    withFlags({ name: journalName, pages: [], ownership: { default: 0 }, ...(journalFolderId ? { folder: journalFolderId } : {}) }, journalCandidate)
  );
  // Foundry v14 can drop pages passed to JournalEntry.create, or keep them and also insert a blank
  // page so the sheet shows the writeup several times. Write the deduped set once when the live
  // count does not already match.
  await writeJournalPages(entry, pageData);
  results.journals.push({ id: entry.id, candidateId: journalCandidate.id, action: "created" });
  if (gmPages.length) await upsertGmOnlyJournal(journalCandidate, gmPages, env, results, journalFolderId);
  return entry;
}

/** GM text is its own journal with default ownership none, so sharing the player journal does not reveal it. */
async function upsertGmOnlyJournal(playerCandidate, pageData, env, results, journalFolderId) {
  const gmCandidate = {
    ...playerCandidate,
    id: `${playerCandidate.id}:gm`,
    ambaId: `${playerCandidate.ambaId}:gm`,
    title: `${playerCandidate.title} (GM)`,
    provenance: { ...(playerCandidate.provenance ?? {}), kind: "gm-journal", artifactId: `${playerCandidate.ambaId}:gm`, sourceObjectId: `${playerCandidate.ambaId}:gm` },
  };
  const ownership = { default: 0 };
  // Legacy GM companions may have inherited the player artifactId. Locate only
  // explicitly GM-tagged entries, never a player-facing journal with that artifactId.
  const existing = contents(env.game?.journal).find((entry) => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === "gm-journal" && (flags.ambaId === gmCandidate.ambaId || flags.sourceObjectId === gmCandidate.ambaId);
  });
  pageData = pageData.map(data => ({ ...data, flags: { ...(data.flags ?? {}), [FLAG_SCOPE]: { pageKey: data.flags?.[FLAG_SCOPE]?.pageKey ?? data.name, source: gmCandidate.ambaId } }, ownership: { default: 0 } }));
  if (!existing && !pageData.length) return null;
  if (existing) {
    if (!pageData.length) {
      const live = contents(existing.pages);
      const foreign = live.filter((page) => {
        const flags = page?.flags?.[FLAG_SCOPE] ?? {};
        return flags.source !== gmCandidate.ambaId && flags.pageKey !== gmCandidate.ambaId;
      });
      if (!foreign.length && typeof existing.delete === "function") {
        await existing.delete();
        results.journals.push({ id: existing.id, candidateId: gmCandidate.id, action: "deleted" });
        return null;
      }
      // Keep GM-authored pages, but retire the old AMBA-managed pages.
      if (await reconcileManagedJournalPages(existing, [], gmCandidate.ambaId, true)) {
        results.journals.push({ id: existing.id, candidateId: gmCandidate.id, action: "updated" });
        return existing;
      }
    }
    if (typeof existing.update === "function") {
      const flags = { ...(existing.flags ?? {}), [FLAG_SCOPE]: { ...(existing.flags?.[FLAG_SCOPE] ?? {}), ...gmCandidate.provenance, ambaId: gmCandidate.ambaId } };
      const privateOwnership = { ...Object.fromEntries(Object.keys(existing.ownership ?? {}).map((id) => [id, 0])), ...ownership };
      await existing.update({ name: gmCandidate.title, ownership: privateOwnership, flags, ...(journalFolderId ? { folder: journalFolderId } : {}) });
    }
    if (!await reconcileManagedJournalPages(existing, pageData, gmCandidate.ambaId, true) && pageData.length) {
      const fallback = mergeForeignJournalPages(existing, pageData, gmCandidate.ambaId);
      if (typeof existing.update === "function") await existing.update(journalParentPages(existing, fallback));
      await writeJournalPages(existing, fallback);
    }
    results.journals.push({ id: existing.id, candidateId: gmCandidate.id, action: "updated" });
    return existing;
  }
  const entry = await env.JournalEntry.create(
    withFlags({ name: gmCandidate.title, pages: [], ownership, ...(journalFolderId ? { folder: journalFolderId } : {}) }, gmCandidate)
  );
  await writeJournalPages(entry, pageData);
  results.journals.push({ id: entry.id, candidateId: gmCandidate.id, action: "created" });
  return entry;
}

/** World documents from this publish, keyed by lower-case name, for RollTable result links. */
function namedDocumentsForRollLinks(env, results) {
  const named = new Map(), ambiguous = new Set();
  const addKey = (key, target) => {
    if (!key || ambiguous.has(key)) return;
    const old = named.get(key);
    if (old && (old.id !== target.id || old.collection !== target.collection)) {
      named.delete(key); ambiguous.add(key); return;
    }
    named.set(key, target);
  };
  const add = (doc, collection, samePublish) => {
    if (!doc?.id) return;
    const flags = doc.flags?.[FLAG_SCOPE] ?? {};
    const target = { collection, id: doc.id, artifactId: flags.artifactId };
    if (samePublish) addKey(String(doc.name ?? "").trim().toLowerCase(), target);
    if (flags.moduleId !== env.manifest?.source?.moduleId) return;
    if (flags.artifactId) addKey("artifact:" + flags.artifactId, target);
    if (collection === "actors" && Number.isInteger(Number(flags.monsterId)) && Number(flags.monsterId) !== 0)
      addKey("monster:" + Number(flags.monsterId), target);
  };
  const actors = contents(env.game?.actors), items = contents(env.game?.items);
  const actorIds = new Set((results.actors ?? []).map(row => row.id));
  const itemIds = new Set((results.items ?? []).map(row => row.id));
  for (const actor of actors) add(actor, "actors", actorIds.has(actor.id));
  for (const item of items) add(item, "items", itemIds.has(item.id));
  return named;
}

// Foundry v14's native TableResult schema uses name, description (HTML) and
// documentUuid. The legacy text/documentId fields are migration inputs only.
function rollResultName(raw, low, high) {
  const label = String(raw).split(" - ")[0]
    .replace(/\[([^\]\r\n]+)\]\([^)\s]+\)/g, "$1")
    .replace(/@[A-Za-z][\w-]*\[[^\]\r\n]+\](?:\{([^{}\r\n]+)\})?/g, "$1")
    .replace(/[*_<>]/g, "").trim();
  return label.length > 96 ? label.slice(0,93).trimEnd() + "." : label || "Result " + (low === high ? low : low + "-" + high);
}

// Only remove a complete plain/visually styled heading. Never discard a
// linked, mechanically enriched or truncated prefix from the rich result.
function rollResultDescription(raw, name) {
  const boundary = raw.indexOf(" - ");
  if (boundary < 0) return raw;
  const prefix = raw.slice(0, boundary).trim();
  const plain = prefix.replace(/^\*\*([^*]+)\*\*$|^\*([^*]+)\*$/g, (_, bold, italic) => bold ?? italic);
  const body = raw.slice(boundary + 3).trim();
  return body && plain === name && !/[\[\]{}@<>]|(?:\bDC\s*\d|\b\d+d\d)/i.test(plain) ? body : raw;
}

export function rollTableCreateData(candidate, namedDocuments = new Map()) {
  const table = candidate.rollTable;
  const formula = typeof table?.formula === "string" ? table.formula.trim() : "";
  const dice = /^(\d+)d(\d+)$/i.exec(formula);
  const count = Number(dice?.[1]), max = count * Number(dice?.[2]);
  if (!dice || !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(max) || max < count) throw new Error("Invalid RollTable formula");
  if (!Array.isArray(table.results) || !table.results.length) throw new Error("RollTable has no results");
  const results = table.results.map(row => {
    const text = String(row?.text ?? "").trim();
    const low = Number(row?.range?.[0]), high = Number(row?.range?.[1]);
    if (!text || !Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < count || high > max || high < low) throw new Error("Invalid RollTable result range or text");
    const common = { range: [low, high], weight: high - low + 1, drawn: false };
    const link = namedDocuments.get(text.toLowerCase());
    if (link && ["actors","items"].includes(link.collection) && /^[\w-]+$/.test(link.id ?? "")) {
      return { type: "document", name: text, documentUuid: (link.collection === "actors" ? "Actor." : "Item.") + link.id, ...common };
    }
    const name = rollResultName(text, low, high);
    return { type: "text", name, description: rollResultDescription(text, name), ...common };
  });
  let next = count;
  for (const result of [...results].sort((a,b) => a.range[0] - b.range[0])) {
    if (result.range[0] !== next) throw new Error("RollTable has a missing or overlapping roll range at " + next);
    next = result.range[1] + 1;
  }
  if (next !== max + 1) throw new Error("RollTable has incomplete roll coverage");
  return {
    name: candidate.title,
    formula,
    replacement: true,
    displayRoll: true,
    // Native Foundry repeats the description in draw chat. Never copy authored guidance here.
    // A safe split manifest without exported guidance uses only its escaped table title.
    description: table.gmGuidance === "" && !table.description?.trim() ? escapeRollResult(candidate.title) : "",
    results,
  };
}

const escapeRollResult = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

// RollTable results are rich text, not Markdown journal pages. Resolve only
// authored links against real installed compendium documents; keep safe HTTP
// links when a catalog lookup fails. Do not expose AMBA authoring URLs in chat.
// Only explicit plural aliases; resolve against a unique installed Actor, never
// fabricate UUIDs or choose among ambiguous matches. Preserve authored labels.
const ROLL_CREATURE_PLURALS = Object.freeze({
  "giant leeches":"Giant Leech", "giant crabs":"Giant Crab", "river drakes":"River Drake",
  "brine sharks":"Brine Shark", "kelpies":"Kelpie", "giant moray eels":"Giant Moray Eel",
  "living waterfalls":"Living Waterfall", "giant jellyfish":"Giant Jellyfish",
  "water scamps":"Water Scamp", "air wisps":"Air Wisp", "air scamps":"Air Scamp",
  "vine leshys":"Vine Leshy", "giant spiders":"Giant Spider", "wolves":"Wolf",
});
function rollWorldUuid(target, label) {
  if (!target || !["actors","items"].includes(target.collection) || !/^[\w-]+$/.test(target.id ?? "") || /[{}\[\]\r\n]/.test(label)) return "";
  return "@UUID[" + (target.collection === "actors" ? "Actor." : "Item.") + target.id + "]{" + escapeRollResult(label) + "}";
}
function rollPlain(text) {
  return escapeRollResult(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/\n/g, "<br>");
}
export async function formatRollTableResult(text, resolve, namedDocuments = new Map(), baseUrl) {
  const raw = String(text ?? "");
  let out = "", offset = 0;
  // Existing explicit Foundry markers are opaque; safe link/format markup is
  // generated from text, so HTML attributes and scripts cannot execute.
  const tokens = /\[([^\]\r\n]+)\]\(([^)\s]+)\)|(@[A-Za-z][\w-]*\[(?:[^\[\]\r\n]|\[[^\]\r\n]*\])*\](?:\{[^{}\r\n]*\})?|\[\[(?:[^\[\]\r\n]|\[[^\]\r\n]*\])*\]\](?:\{[^{}\r\n]*\})?)|\*\*([^*\r\n]+)\*\*|(?<!\*)\*([^*\r\n]+)\*(?!\*)/g;
  for (const match of raw.matchAll(tokens)) {
    out += rollPlain(raw.slice(offset, match.index));
    offset = match.index + match[0].length;
    if (match[3]) { out += escapeRollResult(match[3]); continue; }
    if (match[4] || match[5]) {
      const tag = match[4] ? "strong" : "em";
      out += "<" + tag + ">" + await formatRollTableResult(match[4] ?? match[5], resolve, namedDocuments, baseUrl) + "</" + tag + ">";
      continue;
    }
    const [, label, href] = match;
    const safeLabel = escapeRollResult(label);
    let url;
    try { url = new URL(href); } catch { out += safeLabel; continue; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) { out += safeLabel; continue; }
    const artifact = url.pathname.match(/^\/m\/[^/]+\/a\/([^/]+)\/?$/);
    const ambaOrigin = url.hostname === "amba.unwhelm.online" || (baseUrl && url.origin === safeHttpOrigin(baseUrl));
    const validLabel = !/[{}\[\]\r\n]/.test(label);
    if (ambaOrigin && /^\/m\//.test(url.pathname)) {
      const exact = artifact && namedDocuments.get("artifact:" + artifact[1]);
      const byName = namedDocuments.get(label.trim().toLowerCase());
      const target = exact ?? (artifact && byName?.artifactId === artifact[1] ? byName : null);
      out += rollWorldUuid(target, label) || safeLabel;
      continue;
    }
    const demiplane = url.hostname === "app.demiplane.com" && /^\/nexus\/pathfinder2e\/creature\/[^/]+\/?$/.test(url.pathname);
    const pf2id = url.hostname === "pf2.unwhelm.online" && /^\/monsters\/(-?\d+)\/?$/.exec(url.pathname);
    if (pf2id) {
      const linked = rollWorldUuid(namedDocuments.get("monster:" + Number(pf2id[1])), label);
      if (linked) { out += linked; continue; }
    }
    // Negative PF2 Search ids are homebrew, not evidence of a compendium match.
    const ref = sourceReference(label,url.href) ?? (demiplane || (pf2id && Number(pf2id[1]) > 0)
      ? {kind:"creature",label,href:url.href,...(pf2id ? {sourceSystem:"pf2",sourceId:pf2id[1]} : {})} : null);
    let hit;
    if (ref && resolve && validLabel) {
      hit = await resolve(ref.kind,ref.label,ref);
      const singular = ref.kind === "creature" && ROLL_CREATURE_PLURALS[label.toLowerCase()];
      if (hit?.status === "missing" && singular) hit = await resolve(ref.kind,singular,{...ref,label:singular});
    }
    out += hit?.uuid && validLabel
      ? "@UUID[" + hit.uuid + "]{" + safeLabel + "}"
      : '<a href="' + escapeRollResult(url.href) + '">' + safeLabel + "</a>";
  }
  return enrichFoundryMechanics(out + rollPlain(raw.slice(offset)), { explicitOnly: true });
}

// A parent update merges embedded documents in Foundry. Reconcile results
// through their own API, retaining matching IDs and removing stale copies.
export async function reconcileRollTableResults(table, incoming) {
  const live = contents(table.results);
  if (typeof table.updateEmbeddedDocuments !== "function" ||
      typeof table.createEmbeddedDocuments !== "function" ||
      typeof table.deleteEmbeddedDocuments !== "function") {
    throw new Error("Foundry RollTable embedded result API is unavailable");
  }
  const remaining = new Set(live);
  const sameRange = (a, b) => a.range?.[0] === b.range?.[0] && a.range?.[1] === b.range?.[1];
  const matches = incoming.map(data => {
    const match = [...remaining].find(row => row.type === data.type && sameRange(row, data) &&
      (row.description ?? row.text ?? "") === (data.description ?? data.text ?? "") &&
      (row.name ?? "") === (data.name ?? "") && (row.documentUuid ?? "") === (data.documentUuid ?? ""));
    if (match) remaining.delete(match);
    return match;
  });
  const updates = [], creates = [];
  for (const [index, data] of incoming.entries()) {
    const match = matches[index] ?? [...remaining].find(row => row.type === data.type && sameRange(row, data));
    if (!match) { creates.push(data); continue; }
    remaining.delete(match);
    const id = match.id ?? match._id;
    if (!id) throw new Error("Foundry RollTable result has no ID");
    updates.push({ ...data, _id: id });
  }
  const deletes = [...remaining].map(row => row.id ?? row._id);
  if (deletes.some(id => !id)) throw new Error("Foundry RollTable result has no ID");
  if (updates.length) await table.updateEmbeddedDocuments("TableResult", updates);
  if (creates.length) await table.createEmbeddedDocuments("TableResult", creates);
  if (deletes.length) await table.deleteEmbeddedDocuments("TableResult", deletes);
}

const PRIVATE_ROLL_GUIDANCE_FOLDER = "AMBA - Private GM Guidance";

// RollTable guidance is more restrictive than generic journal fallback.
// Verify ownership before any new secret text is written, never fall back to
// writing pages through a parent that cannot prove its native permissions.
async function upsertPrivateRollGuidance(candidate, guidanceKey, pageData, env, results) {
  if (!env.game?.user?.isGM) throw new Error("Only a GM can publish private RollTable guidance");
  const moduleId = candidate.provenance?.moduleId ?? env.manifest?.source?.moduleId;
  if (!moduleId) throw new Error("Private RollTable guidance lacks module identity");
  const sourceId = guidanceKey + ":gm";
  const matches = contents(env.game?.journal).filter(entry => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === "gm-journal" && flags.moduleId === moduleId &&
      (flags.ambaId === sourceId || flags.sourceObjectId === sourceId);
  });
  if (matches.length > 1) throw new Error("Ambiguous private RollTable guidance journals");
  let entry = matches[0];
  if (!entry && !pageData.length) return null;
  const folder = await ensureFolder(env, "JournalEntry", PRIVATE_ROLL_GUIDANCE_FOLDER);
  if (!folder?.id) throw new Error("Private RollTable guidance folder unavailable");
  const name = "[PRIVATE GM] " + candidate.title + " - RollTable guidance";
  const provenance = { ...(candidate.provenance ?? {}), moduleId, kind: "gm-journal", ambaId: sourceId,
    artifactId: sourceId, sourceObjectId: sourceId, rollTableGuidance: true };
  const flags = { ...(entry?.flags ?? {}), [FLAG_SCOPE]: { ...(entry?.flags?.[FLAG_SCOPE] ?? {}), ...provenance } };
  if (entry) {
    if (typeof entry.update !== "function") throw new Error("Cannot revoke private RollTable journal access");
    await entry.update({ name, folder: folder.id, ownership: privateBookOwnership(entry), flags });
  } else {
    const JournalEntry = foundryDocumentClass(env, "JournalEntry");
    if (!JournalEntry) throw new Error("Private RollTable journal API unavailable");
    // Start with an empty document; no secret text is sent with the create.
    entry = await JournalEntry.create({ name, folder: folder.id, ownership: {default:0}, flags, pages: [] });
  }
  if (!entry?.id || !privateRollGuidanceOwnership(entry, env.game)) throw new Error("Private RollTable journal ownership was not established");
  if (!entry.updateEmbeddedDocuments || !entry.createEmbeddedDocuments || !entry.deleteEmbeddedDocuments) {
    throw new Error("Private RollTable journal page API unavailable");
  }
  const live = contents(entry.pages);
  if (live.some(page => !(page.id ?? page._id))) throw new Error("Private RollTable page has no document ID");
  // Revoke any manually shared page independently of the parent, before
  // changing the text. Do not rely on a combined content/ownership update.
  const revoke = live.filter(page => !privateRollGuidanceOwnership(page, env.game, entry)).map(page => ({
    _id: page.id ?? page._id, ownership: privateBookOwnership(page),
  }));
  if (revoke.length) await entry.updateEmbeddedDocuments("JournalEntryPage", revoke);
  if (!contents(entry.pages).every(page => privateRollGuidanceOwnership(page, env.game, entry))) throw new Error("Private RollTable page ownership was not established");
  const privatePages = pageData.map(page => ({ ...page,
    ownership: { default: 0 },
    flags: { ...(page.flags ?? {}), [FLAG_SCOPE]: { pageKey: page.flags?.[FLAG_SCOPE]?.pageKey ?? page.name, source: sourceId } },
  }));
  if (!await reconcileManagedJournalPages(entry, privatePages, sourceId, true) ||
      !privateRollGuidanceOwnership(entry, env.game) ||
      !contents(entry.pages).every(page => privateRollGuidanceOwnership(page, env.game, entry))) {
    throw new Error("Private RollTable guidance permissions could not be verified");
  }
  results.journals.push({ id: entry.id, candidateId: guidanceKey + ":gm", action: matches.length ? "updated" : "created" });
  return entry;
}

async function upsertRollTable(candidate, env, results, namedDocuments) {
  const RollTable = foundryDocumentClass(env, "RollTable");
  if (typeof RollTable?.create !== "function") throw new Error("Foundry RollTable API is unavailable");
  // A pre-split manifest may already contain unlabeled, flattened GM prompts.
  // Do not guess which parts were private; require a fresh safe server export.
  if (typeof candidate.rollTable?.gmGuidance !== "string" || candidate.rollTable.description?.trim()) {
    throw new Error("RollTable manifest predates private guidance separation; create a new publish job");
  }
  const existing = findDocumentByUpsertKey(contents(env.game?.tables), candidate);
  const data = rollTableCreateData(candidate, namedDocuments);
  for (const row of data.results) {
    if (row.type === "text") {
      const body = await formatRollTableResult(row.description, env.referenceResolver, namedDocuments, env.baseUrl);
      row.description = body ? '<div class="amba-roll-result-body">' + body + "</div>" : "";
    }
  }
  const guidance = candidate.rollTable.gmGuidance.trim();
  // Candidate IDs distinguish subtables sharing an artifact ID. Reuse the
  // existing separately permissioned GM journal path (including its page sync).
  const moduleId = candidate.provenance?.moduleId ?? env.manifest?.source?.moduleId;
  const guidanceKey = "rolltable:" + (moduleId ?? "") + ":" + candidate.id;
  let guidanceId = null;
  // A partial publish can clear the pointer while the companion still exists.
  // Discover it by stable provenance so removal and retries remain idempotent.
  const hasCompanion = contents(env.game?.journal).some(entry => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.kind === "gm-journal" && flags.moduleId === moduleId &&
      (flags.ambaId === guidanceKey + ":gm" || flags.sourceObjectId === guidanceKey + ":gm");
  });
  if (guidance || existing?.flags?.[FLAG_SCOPE]?.rollTableGuidanceId || hasCompanion) {
    try {
      const guideCandidate = { ...candidate, id: guidanceKey, ambaId: guidanceKey };
      const guidePages = guidance ? [await stampJournalPage({
        name: "GM guidance", sourceId: guidanceKey + ":guidance", format: "markdown", text: guidance,
      }, guideCandidate, env)] : [];
      if (guidance && !guidePages.every(Boolean)) throw new Error("Could not prepare private RollTable guidance");
      const guide = await upsertPrivateRollGuidance(candidate, guidanceKey, guidePages.filter(Boolean), env, results);
      if (guidance && !guide?.id) throw new Error("Could not store private RollTable guidance");
      guidanceId = guidance ? guide.id : null;
    } catch (error) {
      // A private companion is optional to the already-separated native
      // results. Report the partial failure, remove any stale pointer and
      // still publish the safe table. Never fall back to public GM text.
      results.errors.push({ candidateId: candidate.id,
        message: "RollTable guidance not published: " + (error?.message ?? String(error)) });
    }
  }
  const presentation = { rollTablePresentation: true, rollTableGuidanceId: guidanceId, rollTableGuidanceKey: guidanceKey };
  const folderId = env.manifest && Array.isArray(candidate.folderPath) && candidate.folderPath.length
    ? (await folderForPath(env, "RollTable", env.manifest, candidate.folderPath))?.id
    : undefined;
  if (folderId) data.folder = folderId;
  results.rollTables ??= [];
  if (existing) {
    const { results: incoming, ...parent } = data;
    if (typeof existing.update !== "function") throw new Error("Foundry RollTable update API is unavailable");
    await existing.update(withFlags(parent, candidate, presentation));
    await reconcileRollTableResults(existing, incoming);
    results.rollTables.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    return existing;
  }
  const table = await RollTable.create(withFlags(data, candidate, presentation));
  results.rollTables.push({ id: table.id, candidateId: candidate.id, action: "created" });
  return table;
}

async function upsertJournal(candidate, env, results) {
  const { game, JournalEntry } = env;
  const existing = findDocumentByUpsertKey(contents(game?.journal).filter((entry) => entry?.flags?.[FLAG_SCOPE]?.kind !== "gm-journal"), candidate);
  const journalFolderId = env.manifest && Array.isArray(candidate.folderPath) && candidate.folderPath.length
    ? (await folderForPath(env, "JournalEntry", env.manifest, candidate.folderPath))?.id
    : undefined;
  const content = candidate.journalHtml ?? `<p>Imported from AMBA (${candidate.kind} ${candidate.ambaId}).</p>`;
  const staged = foundryImageSrc(env.stagedPathFor?.(candidate.id));
  const sourcePages = (Array.isArray(candidate.journalPages) && candidate.journalPages.length
    ? candidate.journalPages
    : [{ name: candidate.title, type: "text", text: content, format: journalContentFormat(content) }]
  ).map((page) => (staged && page?.type === "image" && (!page.src || page.src === candidate.media?.url) ? { ...page, src: staged } : page));
  const usable = sourcePages.filter((page) => foundryJournalPage(page));
  if (!usable.length && sourcePages.some((page) => page?.type === "image" || page?.type === "pdf")) {
    results.errors.push({
      candidateId: candidate.id,
      message: `${candidate.title || candidate.kind}: image was not copied into the world and its URL has no image extension; no journal was written.`,
    });
    return null;
  }
  const expanded = expandJournalPages(sourcePages);
  const pageData = (await Promise.all(expanded.filter((page) => !page.gmOnly).map((page) => stampJournalPage(page, candidate, env)))).filter(Boolean);
  const gmPages = (await Promise.all(expanded.filter((page) => page.gmOnly).map((page) => stampJournalPage(page, candidate, env)))).filter(Boolean);
  if (existing) {
    const reconciled = await reconcileManagedJournalPages(existing, pageData, candidate.ambaId);
    const fallback = reconciled ? [] : mergeForeignJournalPages(existing, pageData, candidate.ambaId);
    if (typeof existing.update === "function") {
      await existing.update({ name: candidate.title, ...(reconciled ? {} : journalParentPages(existing, fallback)), ...(journalFolderId ? { folder: journalFolderId } : {}) });
    }
    if (!reconciled) await writeJournalPages(existing, fallback);
    results.journals.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    await upsertGmOnlyJournal(candidate, gmPages, env, results, journalFolderId);
    return existing;
  }
  const entry = await JournalEntry.create(
    withFlags({ name: candidate.title, pages: [], ...(journalFolderId ? { folder: journalFolderId } : {}) }, candidate)
  );
  await writeJournalPages(entry, pageData);
  if (gmPages.length) await upsertGmOnlyJournal(candidate, gmPages, env, results, journalFolderId);
  results.journals.push({ id: entry.id, candidateId: candidate.id, action: "created" });
  return entry;
}

async function upsertItem(candidate, env, results) {
  const { game, fromUuid } = env;
  const Item = foundryDocumentClass(env, "Item");
  const existing = findDocumentByUpsertKey(contents(game?.items), candidate)
    ?? uniqueUntaggedItem(contents(game?.items), candidate);
  const standalone = candidate.pf2e?.standaloneRule;
  const ruleLevel = candidate.pf2e?.item?.level;
  const ruleFallback = async (reason) => {
    const description = candidate.journalHtml ?? candidate.pf2e?.item?.description;
    if (typeof description !== "string" || !description.trim() || typeof env.JournalEntry?.create !== "function") throw new Error(reason);
    const data = { system: { description: { value: description } } };
    const coverage = await enrichMappedSource(data, [], description, game?.packs ?? [], env.referenceResolver);
    (results.referenceCoverage ??= []).push({ candidateId: candidate.id, ...coverage });
    (results.skipped ??= []).push({ candidateId: candidate.id, reason });
    return upsertJournal({ ...candidate, foundryDocument: "JournalEntry", journalHtml: data.system.description.value }, env, results);
  };
  if (standalone) {
    if (!["spell", "feat"].includes(standalone.kind) || candidate.pf2e?.item?.type !== standalone.kind || (!Number.isInteger(ruleLevel) || ruleLevel < (standalone.kind === "spell" ? 1 : 0) || ruleLevel > (standalone.kind === "spell" ? 10 : 30))) return ruleFallback("Standalone rule requires a valid type and rank/level");
    if (existing && existing.type !== standalone.kind) throw new Error("Existing Item has a different type; review before replacing");
    if (standalone.custom && !validStandaloneRuleSystem(standalone, ruleLevel)) return ruleFallback("Custom standalone rule requires matching Foundry Item JSON");
    if (!standalone.custom && (!/^Compendium\.pf2e\.[^.]+\.Item\.[^.]+$/.test(candidate.pf2e?.compendiumUuid ?? "") || typeof fromUuid !== "function")) return ruleFallback("No verified compendium UUID for standalone rule");
  }
  const nativeSpell = candidate.pf2e?.nativeSpellItem;
  if (nativeSpell && existing) {
    // Standalone spell items are templates; never reset a spent wand or scroll on republication.
    results.items.push({ id: existing.id, candidateId: candidate.id, action: "reused" });
    return existing;
  }
  let data = nativeSpell ? await materializeNativeLoot(nativeSpell, fromUuid) : itemCreatePayload(candidate, env.stagedPathFor?.(candidate.id));
  if (nativeSpell) data = withFlags(data, candidate, { compendiumUuid: nativeSpell.compendiumUuid });
  let nativeCopy = Boolean(nativeSpell);
  const uuid = candidate.pf2e?.compendiumUuid;
  // Do not fabricate catalog treasure if a pack entry disappeared after preview.
  const catalogTreasure = candidate.kind === "treasure";
  if (catalogTreasure && (!uuid || typeof fromUuid !== "function")) {
    return upsertJournal({ ...candidate, foundryDocument: "JournalEntry" }, env, results);
  }
  if (uuid && typeof fromUuid === "function" && !standalone?.custom) {
    let source;
    try { source = await fromUuid(uuid); } catch (error) { if (standalone) return ruleFallback("Standalone rule compendium is unavailable"); throw error; }
    if (standalone && (!source || source.uuid !== uuid || (source.documentName && source.documentName !== "Item") || source.type !== standalone.kind || source.system?.level?.value !== ruleLevel ||
        String(source.name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() !== String(candidate.title ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim())) return ruleFallback("Standalone rule compendium identity changed; review before importing");
    if (catalogTreasure && (!source || (source.documentName && source.documentName !== "Item"))) {
      return upsertJournal({ ...candidate, foundryDocument: "JournalEntry" }, env, results);
    }
    if (source) {
      nativeCopy = true;
      const fromCompendium = game?.items?.fromCompendium;
      data = typeof fromCompendium === "function"
        ? fromCompendium.call(game.items, source)
        : typeof source.toObject === "function" ? source.toObject() : { ...source };
      delete data._id;
      data.name = candidate.title;
      if (standalone) data._stats = { ...(data._stats ?? {}), compendiumSource: uuid };
      data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ...(candidate.provenance ?? {}), ambaId: candidate.ambaId, compendiumUuid: uuid } };
      const quantity = candidate.pf2e?.item?.quantity;
      if (catalogTreasure && Number.isInteger(quantity) && quantity > 0) {
        data.system = { ...(data.system ?? {}), quantity };
      }
    }
  }
  if ((!nativeCopy || standalone) && game?.packs && !(existing && standalone)) {
    const coverage = await enrichMappedSource(data, [], nativeCopy ? "" : candidate.pf2e?.item?.description ?? "", game.packs, env.referenceResolver);
    (results.referenceCoverage ??= []).push({ candidateId: candidate.id, ...coverage });
    data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), referenceCoverage: coverage } };
  }
  if (existing && standalone) {
    const previous = existing.flags?.[FLAG_SCOPE];
    if (!previous || (previous.compendiumUuid ?? null) !== (standalone.custom ? null : uuid)) throw new Error("Standalone rule source changed; review before replacing");
    const kept = { system: { description: { value: existing.system?.description?.value ?? "" } } };
    const coverage = await enrichMappedSource(kept, [], "", game?.packs ?? [], env.referenceResolver);
    const flags = { ...previous, ...candidate.provenance, referenceCoverage: coverage };
    if (typeof existing.update === "function") await existing.update({ "system.description.value": kept.system.description.value, [`flags.${FLAG_SCOPE}`]: flags });
    (results.referenceCoverage ??= []).push({ candidateId: candidate.id, ...coverage });
    results.items.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    return existing;
  }
  if (existing) {
    // The mapped payload owns its AMBA fields, not the rest of the world's
    // metadata. Merge the scoped flags before updating so another publisher
    // (or a GM repair marker) is never silently clobbered.
    data.flags = {
      ...(existing.flags ?? {}),
      ...(data.flags ?? {}),
      [FLAG_SCOPE]: {
        ...(existing.flags?.[FLAG_SCOPE] ?? {}),
        ...(data.flags?.[FLAG_SCOPE] ?? {}),
      },
    };
    // A GM-chosen icon stays. Only a default icon or the last AMBA image is replaced.
    const lastAmbaImg = existing.flags?.[FLAG_SCOPE]?.img;
    if (data.img && existing.img && existing.img !== data.img && !isDefaultItemIcon(existing.img) && existing.img !== lastAmbaImg) {
      delete data.img;
    }
    if (data.img) data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), img: data.img } };
    if (data.system?.runes) data.system.runes = keepHigherRuneRanks(data.system.runes, existing.system?.runes);
    if (typeof existing.update === "function") await existing.update(data);
    results.items.push({ id: existing.id, candidateId: candidate.id, action: "updated" });
    return existing;
  }
  if (typeof Item?.create !== "function") throw new Error("Foundry Item API is unavailable");
  if (env.manifest && Array.isArray(candidate.folderPath) && candidate.folderPath.length) {
    const folder = await folderForPath(env, "Item", env.manifest, candidate.folderPath);
    if (folder?.id) data.folder = folder.id;
  }
  if (data.img) data.flags = { ...(data.flags ?? {}), [FLAG_SCOPE]: { ...(data.flags?.[FLAG_SCOPE] ?? {}), img: data.img } };
  const item = await Item.create(data);
  results.items.push({ id: item.id, candidateId: candidate.id, action: "created" });
  return item;
}

function uniqueUntaggedItem(items, candidate) {
  const name = String(candidate?.title ?? "").trim();
  if (!name) return undefined;
  const type = candidate?.pf2e?.item?.type;
  const matches = items.filter((item) =>
    isUntaggedEmbedded(item) && String(item?.name ?? "").trim() === name && (!type || item?.type === type));
  return matches.length === 1 ? matches[0] : undefined;
}

function isDefaultItemIcon(src) {
  return /^(?:icons\/svg\/|systems\/pf2e\/icons\/default-icons\/)/i.test(String(src ?? ""));
}

/** Pins share their map's provenance, so notes are keyed by candidate id, not artifactId. */
/** Smaller pins (0.2.5). Foundry's Note minimum icon size is 32. */
export const NOTE_ICON_SIZE = 32;
export const NOTE_FONT_SIZE = 18;

export function noteAlreadyPublished(notes, candidate) {
  return Boolean(publishedNote(notes, candidate));
}

function publishedNote(notes, candidate, entry) {
  const flagged = notes.find((note) => note?.flags?.[FLAG_SCOPE]?.candidateId === candidate.id);
  if (flagged) return flagged;
  const untagged = notes.filter((note) => isUntaggedEmbedded(note));
  if (entry?.id) {
    const byEntry = untagged.filter((note) => note.entryId === entry.id);
    if (byEntry.length === 1) return byEntry[0];
  }
  const label = candidate?.pin?.label ?? candidate?.title;
  if (!label) return undefined;
  const byLabel = untagged.filter((note) => note.text === label);
  return byLabel.length === 1 ? byLabel[0] : undefined;
}

function journalForPin(game, candidate) {
  return contents(game?.journal).find((entry) => {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    return flags.ambaId === candidate.ambaId || flags.sourceObjectId === candidate.ambaId || flags.containerId === candidate.ambaId;
  });
}


function isPlayerMainPage(page) {
  const name = String(page?.name ?? "").trim().toLowerCase();
  if (!name || name.endsWith("(gm)")) return false;
  return name === "main" || /(?:^|[\s\u2013\u2014:-])main$/.test(name);
}

function mainPage(entry) {
  const pages = contents(entry?.pages);
  return pages.find((page) => String(page?.name ?? "").trim().toLowerCase() === "main") ?? pages.find(isPlayerMainPage);
}

/** The encounter journal that already holds this pin's read-aloud. Adventure Book is not used. */
export function encounterMainForPin(game, candidate) {
  const containerId = candidate?.pin?.containerId || candidate?.ambaId;
  const moduleId = candidate?.provenance?.moduleId;
  if (!containerId) return undefined;
  const matches = [];
  for (const entry of contents(game?.journal)) {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    if (flags.kind === "gm-journal" || flags.kind === "map-pin-journal" || flags.kind === "adventure-book-act" || flags.kind === "adventure-book-index") continue;
    if ((flags.origin && flags.origin !== "amba") || (flags.moduleId && flags.moduleId !== moduleId)) continue;
    const page = mainPage(entry);
    if (!page) continue;
    // A title or area code is not a source identity. Legacy exact-ID journals
    // still work, but never guess among repeated E1/H1 rooms or duplicate IDs.
    const sameContainer = flags.containerId === containerId ||
      (!flags.containerId && (flags.ambaId === containerId || flags.sourceObjectId === containerId));
    if (sameContainer) matches.push({ entry, pageId: page.id ?? page._id });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// A pin may reuse an independently published encounter Main journal. Do not
// replace that journal or its existing art: only restore a missing, staged Art page
// on a positively identified private AMBA journal.
export async function restoreMissingPinArt(entry, candidate, pages, env, results) {
  const source = entry?.flags?.[FLAG_SCOPE];
  const containerId = candidate?.pin?.containerId || candidate?.ambaId;
  const moduleId = candidate?.provenance?.moduleId;
  const ownership = entry?.ownership;
  const privateJournal = ownership && ownership.default === 0 &&
    Object.entries(ownership).every(([key, value]) => key === "default" || value === 0);
  const art = (pages ?? []).filter(page => page?.type === "image" && page.name === "Art" && !page.gmOnly);
  if (!art.length) return;
  if (!privateJournal || !moduleId || source?.origin !== "amba" || source.moduleId !== moduleId ||
      source.containerId !== containerId || !containerId || typeof entry.createEmbeddedDocuments !== "function") {
    results.skipped.push({ candidateId: candidate.id, reason: "Pin Art page not reconciled: existing journal identity, privacy or page API not verified" });
    return;
  }
  const live = contents(entry.pages);
  // A local Art file stays as the GM left it. An Art page with no file, or with the
  // original /uploads path Foundry could not read, still needs the staged image.
  const existingArt = live.find((page) => page?.name === "Art");
  const existingSrc = typeof existingArt?.src === "string" ? existingArt.src : "";
  if (existingArt && /^worlds\//.test(existingSrc) && foundryImageSrc(existingSrc)) return;
  const page = art.length === 1 ? art[0] : undefined;
  if (!page || typeof page.src !== "string" || !/^worlds\//.test(page.src) || !foundryImageSrc(page.src)) {
    results.skipped.push({ candidateId: candidate.id, reason: "Pin Art page not reconciled: no unique locally staged image" });
    return;
  }
  if (existingSrc === page.src) return;
  const data = await stampJournalPage(page, { ambaId: source.ambaId || entry.id }, env);
  if (!data) return;
  if (existingArt && typeof existingArt.update === "function") {
    await existingArt.update({ src: data.src, type: "image" });
  } else if (existingArt && typeof entry.updateEmbeddedDocuments === "function") {
    await entry.updateEmbeddedDocuments("JournalEntryPage", [{ _id: existingArt.id ?? existingArt._id, src: data.src, type: "image" }]);
  } else {
    await entry.createEmbeddedDocuments("JournalEntryPage", [{ ...data, ownership: { default: 0 } }]);
  }
  results.journals.push({ id: entry.id, candidateId: candidate.id, action: "updated" });
}

async function placeNote(scene, candidate, env, results, journalPages) {
  const pages = Array.isArray(journalPages) ? journalPages : candidate.journalPages;
  const encounterMain = encounterMainForPin(env.game, candidate);
  let entry = encounterMain?.entry;
  let pageId = encounterMain?.pageId;
  if (entry) {
    try { await restoreMissingPinArt(entry, candidate, pages, env, results); }
    catch (err) { results.errors.push({ candidateId: candidate.id, message: "Pin Art page could not be restored: " + (err instanceof Error ? err.message : String(err)) }); }
  }
  // An unlinked pin with no content keeps its label but gets no empty root journal (#314).
  if (!entry && !pinNeedsNoStub({ ...candidate, journalPages: pages })) {
    try {
      entry = await upsertPinJournal({ ...candidate, journalPages: pages }, env, results);
      const main = mainPage(entry);
      if (main) pageId = main.id ?? main._id;
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const flaggedNotes = contents(scene.notes).filter((note) =>
    note?.flags?.[FLAG_SCOPE]?.candidateId === candidate.id
  );
  if (flaggedNotes.length > 1) {
    results.skipped.push({
      candidateId: candidate.id,
      reason: "Multiple AMBA notes match this pin; no note was overwritten.",
    });
    return;
  }
  const sceneNotes = contents(scene.notes);
  const untaggedNotes = sceneNotes.filter((note) => isUntaggedEmbedded(note));
  const label = candidate?.pin?.label ?? candidate?.title;
  const ambiguousByEntry = entry?.id
    ? untaggedNotes.filter((note) => note.entryId === entry.id)
    : [];
  const ambiguousByLabel = label
    ? untaggedNotes.filter((note) => note.text === label)
    : [];
  if (ambiguousByEntry.length > 1 || (!ambiguousByEntry.length && ambiguousByLabel.length > 1)) {
    results.skipped.push({
      candidateId: candidate.id,
      reason: "Multiple untagged notes match this pin; no note was overwritten or duplicated.",
    });
    return;
  }
  const existingNote = publishedNote(sceneNotes, candidate, entry);
  const data = noteCreatePayload(candidate, scene.width ?? 0, scene.height ?? 0);
  if (scene.dimensions && candidate.placement) {
    const point = sceneCanvasPoint(scene, candidate.placement.x, candidate.placement.y);
    data.x = Math.round(point.x);
    data.y = Math.round(point.y);
  }
  data.text = candidate.pin?.label ?? data.text;
  data.iconSize = NOTE_ICON_SIZE;
  data.fontSize = NOTE_FONT_SIZE;
  data.texture = { src: "icons/svg/book.svg" };
  if (entry) data.entryId = entry.id;
  if (pageId) data.pageId = pageId;
  const encounterId = candidate.pin?.containerId;
  const currentEntry = existingNote?.entryId
    ? contents(env.game?.journal).find((row) => row.id === existingNote.entryId)
    : undefined;
  const replaceJournalLink = Boolean(
    entry && existingNote?.entryId && existingNote.entryId !== entry.id && currentEntry?.flags?.[FLAG_SCOPE]
  );
  data.flags[FLAG_SCOPE] = {
    ...data.flags[FLAG_SCOPE], ambaId: candidate.ambaId, candidateId: candidate.id,
    sourceX: data.x, sourceY: data.y, sourceLabel: data.text,
    ...(encounterId ? { encounterId } : {}),
    ...(replaceJournalLink ? { replaceJournalLink: true } : {}),
  };
  data.flags[FLAG_SCOPE].noteSource = noteSourceSnapshot(data);
  if (existingNote) {
    if (typeof existingNote.update === "function") {
      const patch = prepareNoteRepublish(existingNote, data);
      await existingNote.update(patch);
      results.notes.push({ id: existingNote.id, candidateId: candidate.id, action: "updated", gmMoved: Boolean(patch.flags[FLAG_SCOPE].gmMoved) });
    } else {
      results.skipped.push({ candidateId: candidate.id, reason: "note already on scene" });
    }
    return;
  }
  const created = await scene.createEmbeddedDocuments("Note", [data]);
  for (const note of created ?? []) results.notes.push({ id: note.id, candidateId: candidate.id, action: "created" });
}

/**
 * Create or reuse Foundry documents for a prepared job. Never touches a running combat,
 * deletes only retired AMBA-owned book journals, and never overwrites WGUI-owned actors.
 */
export async function publishPreparedJob(job, env) {
  const manifest = job?.manifest;
  if (!manifest) throw new Error("Publish job has no manifest");
  if (typeof env.stagedJournalSrc === "function") {
    for (const candidate of manifest.candidates ?? []) {
      if (Array.isArray(candidate.journalPages)) {
        candidate.journalPages = candidate.journalPages.map((page) => localizeJournalPage(page, env.stagedJournalSrc));
      }
      if (typeof candidate.journalHtml === "string") {
        candidate.journalHtml = rewriteJournalImageRefs(candidate.journalHtml, env.stagedJournalSrc);
      }
      if (candidate.kind === "narrative-npc" && typeof candidate.npcNotes?.description === "string") {
        candidate.npcNotes = { ...candidate.npcNotes, description: localizeNpcArtImages(candidate, env) };
      }
    }
  }
  const results = { scenes: [], actors: [], tokens: [], items: [], notes: [], journals: [], skipped: [], errors: [] };
  // Map staging failures are reported by upsertScene. Keep other staging
  // diagnostics too; a creature portrait retry can still succeed afterward.
  for (const warning of env.mapWarnings ?? []) {
    if (manifest.candidates.some(candidate => candidate.id === warning.candidateId && candidate.kind === "map")) continue;
    if (typeof warning.message !== "string") continue;
    results.skipped.push({ candidateId: warning.candidateId, reason: "Initial media staging: " + warning.message.replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1") });
  }
  const progress = typeof env.onProgress === "function" ? env.onProgress : () => {};
  const active = manifest.candidates.filter(ACTIVE);
  // Snapshot before creating any scenes/actors: an older publication may already have
  // awarded a prose-only reward. No inventory history can prove that it is unclaimed.
  const moduleId = manifest.source?.moduleId;
  const priorPublishedModule = Boolean(moduleId && [env.game?.actors, env.game?.scenes, env.game?.items, env.game?.journal]
    .some(collection => contents(collection).some(doc => doc?.flags?.[FLAG_SCOPE]?.moduleId === moduleId &&
      doc?.flags?.[FLAG_SCOPE]?.origin === "amba")));
  progress("Creating scenes");
  const scenes = await upsertScenes(manifest, env, results);
  const narrationByContainer = narrationPagesByContainer(manifest);
  const narrationClaimed = new Set();
  const indexByScene = new Map();
  const pins = [];
  const journals = [];
  const publishEnv = { ...env, manifest, priorPublishedModule, tokenLabels: env.tokenLabels ?? tokenLabelsFor(active), referenceResolver: env.referenceResolver ?? (env.game?.packs ? createReferenceResolver(env.game.packs) : undefined) };
  const bookCandidates = active.filter((candidate) => candidate.adventureBook && candidate.foundryDocument === "JournalEntry");
  const bookLinks = { index: undefined, acts: new Map() };
  for (const entry of contents(env.game?.journal)) {
    const flags = entry?.flags?.[FLAG_SCOPE] ?? {};
    if (flags.kind === "adventure-book-index" && flags.moduleId === manifest.source?.moduleId) bookLinks.index = entry;
    if (flags.kind === "adventure-book-act" && flags.moduleId === manifest.source?.moduleId && flags.containerId) {
      bookLinks.acts.set(flags.containerId, entry);
    }
  }
  const bookEntries = new Map();
  let bookFailed = false;
  for (const candidate of bookCandidates) {
    try {
      const entry = await upsertAdventureBook(candidate, publishEnv, results, bookLinks);
      bookEntries.set(candidate.id, entry);
      if (candidate.adventureBook.role === "index") bookLinks.index = entry;
      else if (candidate.adventureBook.actId) bookLinks.acts.set(candidate.adventureBook.actId, entry);
    } catch (err) {
      bookFailed = true;
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }

  const sceneFor = (candidate) => scenes.get(candidate.sceneId) ?? scenes.get(candidate.provenance?.artifactId);
  for (const candidate of active) {
    if (candidate.kind !== "npc-folder" || !candidate.folderPath?.length) continue;
    try {
      await folderForPath(publishEnv, "Actor", manifest, candidate.folderPath);
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const pcIndexRef = { value: 0 };
  const pcTokensOn = pcPlaceholdersAllowed(manifest, env);
  const total = active.length;
  let n = 0;
  for (const candidate of active) {
    if (candidate.adventureBook) continue;
    n += 1;
    try {
      if (candidate.foundryDocument === "Actor") {
        progress(`Importing actor ${n} of ${total}: ${candidate.name ?? candidate.title ?? candidate.id}`);
      } else if (candidate.foundryDocument === "JournalEntry") {
        progress(`Creating journal ${n} of ${total}: ${candidate.name ?? candidate.id}`);
      }
      if (candidate.kind === "pc-placeholder") {
        if (!env.importPcTokens) {
          results.skipped.push({ candidateId: candidate.id, reason: "PC tokens off" });
        } else if (!pcTokensOn) {
          results.skipped.push({ candidateId: candidate.id, reason: "WGUI PCs present" });
        } else {
          const scene = sceneFor(candidate) ?? scenes.values().next().value;
          if (scene) await placePcToken(scene, candidate, publishEnv, results, pcIndexRef);
        }
      } else if (candidate.kind === "narrative-npc") {
        const folder = await actorFolderForCandidate(publishEnv, candidate, manifest);
        await upsertNarrativeNpc(candidate, publishEnv, results, folder?.id);
        continue;
      } else if (candidate.foundryDocument === "Actor") {
        const scene = sceneFor(candidate);
        const folder = await actorFolderForCandidate(publishEnv, candidate, manifest);
        const actor = await upsertActor(candidate, publishEnv, results, folder?.id);
        if (!actor) continue;
        if (candidate.kind === "creature" || candidate.kind === "hazard") {
          // Custom creatures and traps: fill level, attributes, skills, languages, traits, Strikes,
          // actions, passives and hazard actions that the create or reuse path did not write.
          const filled = await completeAmbaActor(actor, candidate, {
            ...pf2eSlugSets(),
            packs: publishEnv.game?.packs,
            referenceResolver: publishEnv.referenceResolver,
            moduleTitle: trimmedName(manifest.source?.moduleTitle),
            inCombat: (doc) => actorInStartedCombat(publishEnv.game ?? env.game ?? globalThis.game, doc.id),
          });
          if (filled.referenceCoverage) (results.referenceCoverage ??= []).push({ candidateId: candidate.id, ...filled.referenceCoverage });
          if (filled.error) console.warn("amba-bridge | stat block fill", candidate.title, filled.error);
          else if (filled.updated.length || filled.created.length || filled.patched.length) console.info("amba-bridge | stat block fill", candidate.title, [...filled.updated, ...filled.created]);
        }
        if (!scene) {
          results.skipped.push({ candidateId: `${candidate.id}:token`, reason: "no map, so no scene for tokens" });
          continue;
        }
        if (candidate.kind === "loot") {
          await placeLootToken(scene, actor, candidate, publishEnv, results);
          continue;
        }
        if (!indexByScene.has(scene.id)) indexByScene.set(scene.id, { value: 0 });
        await placeTokens(scene, actor, candidate, publishEnv, results, indexByScene.get(scene.id));
      } else if (candidate.foundryDocument === "Playlist") {
        const playlist = await applyPlaylistPush({ ...candidate.playlist, play: false, folderPath: candidate.playlist?.folderPath ?? candidate.folderPath }, {
          playlists: env.playlists ?? env.game?.playlists,
          Playlist: env.Playlist,
          Folder: env.Folder,
          game: env.game,
          folderForPath: (folderType, path) => folderForPath(publishEnv, folderType, manifest, path),
        });
        if (!playlist || playlist.skipped) throw new Error("No playable playlist was published");
        (results.playlists ??= []).push({
          candidateId: candidate.id,
          id: playlist.id,
          name: playlist.name,
          containerId: String(candidate.playlist?.containerId ?? ""),
        });
      } else if (candidate.foundryDocument === "Item") {
        await upsertItem(candidate, publishEnv, results);
      } else if (candidate.foundryDocument === "JournalEntry") {
        // Act tables of contents are written after the pins, so their room links resolve (#437).
        if (candidate.kind === ACT_TOC_KIND) continue;
        // Deferred until after actors and items so journal prose can dynamically link them (#440).
        journals.push(candidate);
      } else if (candidate.foundryDocument === "RollTable") {
        // Created after actors and items so a row can link a document from this publish.
      } else if (candidate.foundryDocument === "Note" && candidate.placement && sceneFor(candidate)) {
        pins.push(candidate);
      }
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  // Build dynamic Actor/Item link index after all actors and items exist (#440).
  publishEnv.journalDocumentLinks = buildJournalDocumentLinkIndex({
    actors: contents(publishEnv.game?.actors),
    items: contents(publishEnv.game?.items),
    actorIds: new Set((results.actors ?? []).map((row) => row.id)),
    itemIds: new Set((results.items ?? []).map((row) => row.id)),
    moduleId: manifest.source?.moduleId,
    manifest,
  });
  // Resolve adventure book index, previous/next, and dynamic document links after actors and items exist.
  for (const candidate of bookCandidates) {
    if (!bookEntries.has(candidate.id)) continue;
    try {
      await upsertAdventureBook(candidate, publishEnv, results, bookLinks, false, bookEntries.get(candidate.id));
    } catch (err) {
      bookFailed = true;
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const fullBookIndex = bookCandidates.find((candidate) => candidate.adventureBook?.role === "index" && Array.isArray(candidate.adventureBook.actIds));
  if (fullBookIndex && !bookFailed) {
    try {
      await retireDeletedAdventureBooks(fullBookIndex, publishEnv, results);
    } catch (err) {
      results.errors.push({ candidateId: fullBookIndex.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const candidate of journals) {
    try {
      await upsertJournal(candidate, publishEnv, results);
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const rollTables = active.filter((candidate) => candidate.foundryDocument === "RollTable");
  if (rollTables.length) {
    progress(`Creating ${rollTables.length} roll table${rollTables.length === 1 ? "" : "s"}`);
    const namedDocuments = namedDocumentsForRollLinks(publishEnv, results);
    for (const candidate of rollTables) {
      try {
        await upsertRollTable(candidate, publishEnv, results, namedDocuments);
      } catch (err) {
        results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  // Notes last, so they can link to journals created in this run.
  if (pins.length) progress(`Placing ${pins.length} map pins`);
  const pagesForPin = (candidate) => {
    if (Array.isArray(candidate.journalPages) && candidate.journalPages.length) return candidate.journalPages;
    const key = candidate.pin?.containerId || candidate.ambaId;
    if (key && narrationByContainer.has(key)) {
      narrationClaimed.add(key);
      return narrationByContainer.get(key);
    }
    return [];
  };
  for (const candidate of pins) {
    const linked = pagesForPin(candidate);
    if (!linked.length && candidate.pin?.containerId) {
      results.skipped.push({
        candidateId: candidate.id,
        reason: "pin has no container match for narration; list position was not used",
      });
    }
  }
  for (const candidate of pins) {
    try {
      const pages = pagesForPin(candidate);
      await placeNote(sceneFor(candidate), candidate, publishEnv, results, pages);
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  if (manifest.triggerJournalEntries != null) {
    const byScene = new Map();
    for (const candidate of pins) {
      const scene = sceneFor(candidate);
      if (!scene) continue;
      const group = byScene.get(scene) ?? [];
      group.push({ ...candidate, journalPages: pagesForPin(candidate) });
      byScene.set(scene, group);
    }
    for (const [scene, group] of byScene) {
      try {
        await syncJournalPinRegions(scene, group, manifest.triggerJournalEntries === true);
      } catch (err) {
        results.errors.push({ message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  for (const [containerId, pages] of narrationByContainer) {
    if (narrationClaimed.has(containerId) || !pages.length) continue;
    const pageGroups = new Map();
    for (const page of pages) {
      const pageId = page.ambaId || `${containerId}:${page.name}`;
      const group = pageGroups.get(pageId) ?? [];
      group.push(page);
      pageGroups.set(pageId, group);
    }
    for (const [pageId, group] of pageGroups) {
      const page = group[0];
      const onContainer = (manifest.candidates ?? []).filter((row) => row.provenance?.containerId === containerId && row.folderPath?.length);
      const folderPath = (onContainer.find((row) => row.kind === "narrative") ?? onContainer.find((row) => row.foundryDocument !== "Actor") ?? onContainer[0])?.folderPath;
      try {
        await upsertPinJournal(
          {
            id: pageId,
            ambaId: pageId,
            title: page.name,
            kind: "narrative",
            foundryDocument: "JournalEntry",
            journalPages: group,
            ...(folderPath ? { folderPath } : {}),
            provenance: { containerId, sourceObjectId: pageId, kind: "narrative", origin: "amba" },
          },
          publishEnv,
          results
        );
      } catch (err) {
        results.errors.push({ candidateId: pageId, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  await linkPinsToPlaylists([...new Set(scenes.values())], env, results);
  for (const candidate of active.filter((row) => row.kind === ACT_TOC_KIND && row.foundryDocument === "JournalEntry")) {
    try {
      await upsertActToc(candidate, publishEnv, results, folderForPath);
    } catch (err) {
      results.errors.push({ candidateId: candidate.id, message: err instanceof Error ? err.message : String(err) });
    }
  }
  const combatScope = new Map();
  const noteScope = new Map();
  const includeEncounter = (scope, scene, encounterId) => {
    if (!scene?.id || !encounterId) return;
    if (!scope.has(scene.id)) scope.set(scene.id, new Set());
    scope.get(scene.id).add(encounterId);
  };
  for (const candidate of active) {
    const scene = sceneFor(candidate);
    if (candidate.foundryDocument === "Actor" && candidate.kind !== "pc-placeholder" && candidate.kind !== "narrative-npc" && candidate.kind !== "loot") {
      const encounterId = candidate.tokenAnchor?.containerId ?? candidate.provenance?.containerId;
      includeEncounter(combatScope, scene, encounterId);
      includeEncounter(noteScope, scene, encounterId);
    } else if (candidate.foundryDocument === "Note") {
      includeEncounter(noteScope, scene, candidate.pin?.containerId ?? candidate.ambaId);
    }
  }
  await syncEncounterCombats([...new Set(scenes.values())], env, results, progress, combatScope, noteScope);
  if (bookEntries.size) {
    try {
      await linkAdventureBookToWorld(bookEntries.values(), env.game);
    } catch (err) {
      results.errors.push({ candidateId: "adventure-book", message: err instanceof Error ? err.message : String(err) });
    }
  }
  if (env.exportCompendiums === true) {
    try {
      progress("Exporting reusable compendiums");
      results.compendiums = await exportPublishedCompendiums(manifest, results, env);
    } catch (err) {
      results.errors.push({ candidateId: "compendium", message: err instanceof Error ? err.message : String(err) });
    }
  }
  try {
    await fileNpcPrivateCompanions(publishEnv);
  } catch (err) {
    results.errors.push({ candidateId: "npc-gm-notes", message: err instanceof Error ? err.message : String(err) });
  }
  return results;
}

/** Legacy tokens (before tokenKey) still carry artifactId + copy; derive the same key. */
function tokenKeyOf(flags) {
  if (typeof flags?.tokenKey === "string") return flags.tokenKey;
  if (flags?.kind === "creature-token" && typeof flags.artifactId === "string" && Number.isInteger(flags.copy)) {
    return `${flags.artifactId}:${flags.copy}`;
  }
  return undefined;
}

/**
 * "Gather enemy token positions": read AMBA enemy, hazard, and loot tokens on the job's scene
 * maps and return their centers as 0-1 of the map image, plus elevation and rotation, keyed by
 * tokenKey. PCs and tokens AMBA did not place are left out.
 */
const GATHERED_ACTOR_TYPES = new Set(["npc", "hazard", "loot"]);

export function collectTokenPositions(job, env = {}) {
  const game = env.game ?? globalThis.game;
  const mapIds = new Set(job?.collect?.mapArtifactIds ?? []);
  const results = { positions: [], skipped: [], errors: [] };
  for (const scene of contents(game?.scenes)) {
    const mapArtifactId = scene?.flags?.[FLAG_SCOPE]?.artifactId;
    if (!mapArtifactId || !mapIds.has(mapArtifactId)) continue;
    const cell = scene.grid?.size ?? DEFAULT_SCENE.cellSize;
    for (const token of contents(scene.tokens)) {
      const flags = token?.flags?.[FLAG_SCOPE];
      const tokenKey = tokenKeyOf(flags);
      if (!tokenKey) continue;
      const actorType = token.actor?.type;
      if (actorType && !GATHERED_ACTOR_TYPES.has(actorType)) {
        results.skipped.push({ candidateId: tokenKey, reason: `not an enemy, hazard, or loot (${actorType})` });
        continue;
      }
      const cx = Number(token.x ?? 0) + (Number(token.width ?? 1) * cell) / 2;
      const cy = Number(token.y ?? 0) + (Number(token.height ?? 1) * cell) / 2;
      const point = sceneNormalizedPoint(scene, cx, cy);
      results.positions.push({
        mapArtifactId,
        tokenKey,
        x: point.x,
        y: point.y,
        elevation: Number(token.elevation ?? 0) || 0,
        rotation: Number(token.rotation ?? 0) || 0,
      });
    }
  }
  return results;
}

const combatSceneId = (combat) => combat?.scene?.id ?? combat?.scene ?? combat?._source?.scene ?? null;

/** The combat for this encounter on this scene. Same tag as "Start encounter" (#27): flags.amba-bridge.encounterId + scene. */
export function findEncounterCombat(game, sceneId, encounterId) {
  return contents(game?.combats).find(
    (combat) => combat?.flags?.[FLAG_SCOPE]?.encounterId === encounterId && combatSceneId(combat) === sceneId
  );
}

/**
 * One inactive, unstarted Combat per encounter with placed AMBA tokens, scene-linked, holding only
 * that encounter's creature/trap tokens (tokens tagged with flags.amba-bridge.encounterId; PC tokens
 * are never tagged). Re-publish reuses the tagged combat: adds missing tokens and drops combatants
 * whose token is gone or is an AMBA token of another encounter. Combatants the GM added (e.g. PCs)
 * are kept. A combat that has already started is left alone.
 */
async function syncEncounterCombats(sceneList, env, results, progress, combatScope, noteScope) {
  results.combats = results.combats ?? [];
  const CombatClass = env.Combat ?? globalThis.CONFIG?.Combat?.documentClass ?? globalThis.Combat;
  const groups = [];
  for (const scene of sceneList) {
    if (!scene?.id) continue;
    const byEncounter = new Map();
    for (const token of contents(scene.tokens)) {
      const encounterId = token?.flags?.[FLAG_SCOPE]?.encounterId;
      if (!encounterId || !token.id || !combatScope.get(scene.id)?.has(encounterId)) continue;
      if (!byEncounter.has(encounterId)) byEncounter.set(encounterId, []);
      byEncounter.get(encounterId).push(token);
    }
    for (const [encounterId, tokens] of byEncounter) groups.push({ scene, encounterId, tokens });
  }
  // No Combat API (headless tests, very old cores): publish everything else, no combats.
  if (groups.length && typeof CombatClass?.create === "function") {
  progress(`Creating combats for ${groups.length} encounter${groups.length === 1 ? "" : "s"}`);
  for (const { scene, encounterId, tokens } of groups) {
    try {
      let combat = findEncounterCombat(env.game, scene.id, encounterId);
      let action = "unchanged";
      if (combat && (combat.started || Number(combat.round) > 0)) {
        results.skipped.push({ candidateId: `combat:${encounterId}`, reason: "combat already started; left as is" });
        continue;
      }
      if (!combat) {
        // Always pass scene (else Foundry makes a global combat shown on every scene). Never active.
        combat = await CombatClass.create({ scene: scene.id, active: false, flags: { [FLAG_SCOPE]: { encounterId } } });
        if (Array.isArray(env.game?.combats?.contents)) env.game.combats.contents.push(combat);
        else if (Array.isArray(env.game?.combats)) env.game.combats.push(combat);
        action = "created";
      }
      if (combatSceneId(combat) !== scene.id && typeof combat.update === "function") {
        await combat.update({ scene: scene.id });
        if (action === "unchanged") action = "updated";
      }
      const sceneTokens = contents(scene.tokens);
      const tokenById = new Map(sceneTokens.map((t) => [t.id, t]));
      const want = new Set(tokens.map((t) => t.id));
      const current = contents(combat.combatants);
      const stale = current
        .filter((c) => {
          const token = tokenById.get(c.tokenId);
          if (!token) return true;
          return Boolean(token.flags?.[FLAG_SCOPE]?.encounterId) && !want.has(c.tokenId);
        })
        .map((c) => c.id);
      const have = new Set(current.map((c) => c.tokenId));
      // Map tokens stay hidden until Start encounter. Combatants stay visible in the
      // tracker; hidden combatants render as "Unknown Combatant" on every scene.
      const rows = tokens
        .filter((t) => !have.has(t.id))
        .map((t) => ({ tokenId: t.id, sceneId: scene.id, actorId: t.actorId ?? t.actor?.id, hidden: false }));
      const masked = current
        .filter((c) => c.hidden && want.has(c.tokenId) && !stale.includes(c.id))
        .map((c) => ({ _id: c.id, hidden: false, sceneId: scene.id, actorId: c.actorId ?? tokenById.get(c.tokenId)?.actorId }));
      if (stale.length && typeof combat.deleteEmbeddedDocuments === "function") {
        await combat.deleteEmbeddedDocuments("Combatant", stale);
      }
      if (masked.length && typeof combat.updateEmbeddedDocuments === "function") {
        await combat.updateEmbeddedDocuments("Combatant", masked);
        if (action === "unchanged") action = "updated";
      }
      if (rows.length) await combat.createEmbeddedDocuments("Combatant", rows);
      if (action === "unchanged" && (stale.length || rows.length)) action = "updated";
      results.combats.push({ id: combat.id, encounterId, sceneId: scene.id, action, added: rows.length, removed: stale.length });
    } catch (err) {
      results.errors.push({ candidateId: `combat:${encounterId}`, message: err instanceof Error ? err.message : String(err) });
    }
  }
  }
  await linkSceneNotesToCombats(sceneList, env, noteScope);
}

/** Idempotent @UUID playlist link for a pin journal page. Updates the label if the name changed. */
export function applyPlaylistLinkToPageText(content, playlist) {
  const id = String(playlist?.id ?? "").trim();
  if (!id) return content;
  const name = String(playlist.name || "AMBA Soundscape").slice(0, 100);
  const link = `@UUID[Playlist.${id}]{${name}}`;
  const current = String(content ?? "");
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`@UUID\\[Playlist\\.${escaped}\\](?:\\{[^}]*\\})?`);
  if (pattern.test(current)) return current.replace(pattern, link);
  const paragraph = `<p>${link}</p>`;
  const trimmed = current.replace(/(?:\r?\n)+$/, "");
  return trimmed ? `${trimmed}\n${paragraph}` : paragraph;
}

async function appendPlaylistLinkToNoteJournal(note, playlist, env) {
  const entry = contents(env.game?.journal).find((row) => row.id === note.entryId);
  if (!entry) return;
  const page = contents(entry.pages).find((row) => (row.id ?? row._id) === note.pageId) ?? mainPage(entry);
  if (!page) return;
  const current = typeof page.text === "string" ? page.text : (page.text?.content ?? "");
  const next = applyPlaylistLinkToPageText(current, playlist);
  if (next === current) return;
  const text = typeof page.text === "string" ? next : { ...(page.text ?? {}), content: next };
  if (typeof entry.updateEmbeddedDocuments === "function") {
    await entry.updateEmbeddedDocuments("JournalEntryPage", [{ _id: page.id ?? page._id, text }]);
    if (page.text && typeof page.text === "object") page.text = { ...page.text, content: next };
    else page.text = text;
  } else if (typeof page.update === "function") {
    await page.update({ text });
  }
}

/**
 * After playlists and pins exist, store playlistId on the encounter Note and append
 * a journal @UUID link. Does not autoplay, set Scene.playlist, or start pin playback.
 */
export async function linkPinsToPlaylists(sceneList, env, results) {
  const playlists = contents(env.playlists ?? env.game?.playlists);
  const byContainer = new Map();
  for (const playlist of playlists) {
    const containerId = playlist.getFlag?.("amba-bridge", "containerId") ?? playlist.flags?.["amba-bridge"]?.containerId;
    if (containerId && playlist.id) byContainer.set(containerId, playlist);
  }
  for (const row of results.playlists ?? []) {
    if (row?.containerId && row.id && !byContainer.has(row.containerId)) {
      byContainer.set(row.containerId, { id: row.id, name: row.name, flags: { [FLAG_SCOPE]: { containerId: row.containerId } } });
    }
  }
  for (const scene of sceneList) {
    for (const note of contents(scene?.notes)) {
      const flags = note?.flags?.[FLAG_SCOPE];
      const encounterId = flags?.encounterId;
      const playlist = encounterId ? byContainer.get(encounterId) : undefined;
      if (!playlist || typeof note.update !== "function") continue;
      if (flags.playlistId !== playlist.id) {
        await note.update({ [`flags.${FLAG_SCOPE}.playlistId`]: playlist.id });
        if (note.flags?.[FLAG_SCOPE]) note.flags[FLAG_SCOPE].playlistId = playlist.id;
      }
      const entry = contents(env.game?.journal).find((row) => row.id === note.entryId);
      if (entry && typeof entry.update === "function") {
        const entryFlags = entry.flags?.[FLAG_SCOPE] ?? {};
        if (entryFlags.playlistId !== playlist.id) {
          await entry.update({ [`flags.${FLAG_SCOPE}.playlistId`]: playlist.id });
          if (entry.flags?.[FLAG_SCOPE]) entry.flags[FLAG_SCOPE].playlistId = playlist.id;
          else entry.flags = { ...(entry.flags ?? {}), [FLAG_SCOPE]: { ...entryFlags, playlistId: playlist.id } };
        }
      }
      await appendPlaylistLinkToNoteJournal(note, playlist, env);
    }
  }
}

/** Notes are placed before combats exist, and a re-publish skips pins already on the scene.
 *  Store the combat id on each encounter pin so a click can open that combat. */
async function linkSceneNotesToCombats(sceneList, env, noteScope) {
  for (const scene of sceneList) {
    for (const note of contents(scene?.notes)) {
      const flags = note?.flags?.[FLAG_SCOPE];
      const encounterId = flags?.encounterId;
      if (!encounterId || !noteScope.get(scene.id)?.has(encounterId) || typeof note.update !== "function") continue;
      const combat = findEncounterCombat(env.game, scene.id, encounterId);
      if (!combat?.id || flags.combatId === combat.id) continue;
      await note.update({ [`flags.${FLAG_SCOPE}.combatId`]: combat.id });
      if (note.flags?.[FLAG_SCOPE]) note.flags[FLAG_SCOPE].combatId = combat.id;
    }
  }
}

export async function reportJobComplete(baseUrl, jobId, token, results, fetchImpl = globalThis.fetch) {
  const url = `${String(baseUrl).replace(/\/$/, "")}/api/foundry/publish-jobs/${encodeURIComponent(jobId)}/complete`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-amba-foundry-job-token": token },
    body: JSON.stringify({ results }),
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json())?.error ?? "";
    } catch {
      // non-JSON error body
    }
    throw new Error(`Publish job completion failed (${response.status}${detail ? `: ${detail}` : ""})`);
  }
  return response.json();
}

function escapeSummary(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Foundry chat card left in the log when a publish finishes. */
export function publishSummaryHtml(results) {
  const summary = summarizePublishResults(results);
  if (Array.isArray(results.positions)) {
    return `<div class="amba-publish-summary"><h2>AMBA gather</h2><p>${escapeSummary(summary.message)}</p></div>`;
  }
  const rows = [
    ["Scenes", results.scenes?.length ?? 0],
    ["Actors", results.actors?.length ?? 0],
    ["Items", results.items?.length ?? 0],
    ["Tokens", results.tokens?.length ?? 0],
    ["Journals", results.journals?.length ?? 0],
    ["Notes", results.notes?.length ?? 0],
    ["Combats", results.combats?.length ?? 0],
    ["Compendium packs", results.compendiums?.length ?? 0],
  ];
  const list = rows.map(([label, count]) => `<li><strong>${count}</strong> ${label}</li>`).join("");
  const errors = (results.errors ?? []).slice(0, 5).map((error) => `<li>${escapeSummary(error.message)}</li>`).join("");
  return `<div class="amba-publish-summary"><h2>AMBA publish</h2><ul>${list}</ul>${errors ? `<p><strong>Problems</strong></p><ul>${errors}</ul>` : ""}</div>`;
}

/** Posts the summary to the Foundry chat log, visible to the GM. */
export async function postPublishSummary(results, env = {}) {
  const ChatMessage = env.ChatMessage ?? foundryDocumentClass(env, "ChatMessage");
  if (typeof ChatMessage?.create !== "function") return null;
  const userId = env.game?.user?.id;
  const styles = foundryConst().CHAT_MESSAGE_STYLES ?? {};
  return ChatMessage.create({
    content: publishSummaryHtml(results),
    style: styles.OTHER ?? 0,
    whisper: userId ? [userId] : [],
    speaker: ChatMessage.getSpeaker?.({ alias: "AMBA" }) ?? { alias: "AMBA" },
  });
}

/** Confirm copy for a smart update. Null when this job is a first publish. */
export function updateImportPrompt(job) {
  if (job?.manifest?.updateMode !== "smart") return null;
  const kept = (job.manifest.candidates ?? []).filter((candidate) => candidate.kind === "map" && candidate.media?.skipMedia).length;
  const maps = `${kept} unchanged map${kept === 1 ? "" : "s"}`;
  return {
    label: "Update",
    content: `<p>This import keeps ${maps} and updates the rest in place.</p>`,
  };
}

const LOOT_UNRESOLVED_REASON = /^Loot item (.+): unresolved; not created\.$/;
const LOOT_LINE = /^Loot item /;
const LOOT_WARNING_NAME_CAP = 5;

function cappedLootNames(names) {
  const unique = [...new Set(names.map((name) => String(name ?? "").trim()).filter(Boolean))];
  if (!unique.length) return "";
  const shown = unique.slice(0, LOOT_WARNING_NAME_CAP);
  const extra = unique.length - shown.length;
  return extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
}

/** Concise GM-facing summary of unresolved shop/loot lines and loot embed failures. */
export function lootPublishWarningSummary(results) {
  const unresolved = [];
  const otherSkips = [];
  for (const row of results?.skipped ?? []) {
    const reason = String(row?.reason ?? "");
    const match = LOOT_UNRESOLVED_REASON.exec(reason);
    if (match) unresolved.push(match[1]);
    else if (LOOT_LINE.test(reason)) otherSkips.push(reason.replace(/^Loot item /, "").replace(/; not created\.$/, ""));
  }
  const lootErrors = (results?.errors ?? [])
    .map((row) => String(row?.message ?? ""))
    .filter((message) => LOOT_LINE.test(message));
  if (!unresolved.length && !otherSkips.length && !lootErrors.length) return null;
  const parts = [];
  if (unresolved.length) {
    const count = new Set(unresolved).size;
    parts.push(`${count} shop/loot item${count === 1 ? "" : "s"} not matched: ${cappedLootNames(unresolved)}`);
  }
  if (lootErrors.length) {
    parts.push(`${lootErrors.length} loot item error${lootErrors.length === 1 ? "" : "s"}: ${cappedLootNames(lootErrors.map((message) => message.replace(/^Loot item /, "").split(":")[0]))}`);
  }
  if (otherSkips.length) {
    parts.push(`${otherSkips.length} loot item${otherSkips.length === 1 ? "" : "s"} skipped: ${cappedLootNames(otherSkips)}`);
  }
  return `AMBA publish: ${parts.join("; ")}. Check the merchant or loot actor description.`;
}

/** One-line notification for a finished publish; completion/report failures are called out separately. */
export function summarizePublishResults(results) {
  if (Array.isArray(results.positions)) {
    const failed = results.errors.length;
    return {
      level: failed ? "warn" : "info",
      message: `AMBA gather: ${results.positions.length} enemy token positions sent` + (failed ? `; ${results.errors[0].message}` : ""),
    };
  }
  const counts = `${results.scenes.length} scenes, ${results.actors.length} actors, ${results.items?.length ?? 0} items, ${results.tokens.length} tokens, ${results.journals.length} journals, ${results.notes.length} notes${results.rollTables?.length ? `, ${results.rollTables.length} roll tables` : ""}${results.combats?.length ? `, ${results.combats.length} combats` : ""}${results.compendiums?.length ? `, ${results.compendiums.length} compendium packs` : ""}`;
  const jobError = results.errors.find((e) => e.candidateId === "job");
  const other = results.errors.filter((e) => e.candidateId !== "job");
  return {
    level: jobError || other.length ? (other.length ? "error" : "warn") : "info",
    message:
      `AMBA publish: ${counts}` +
      (results.skipped?.filter((row) => row?.reason === "unchanged-since-baseline").length
        ? `; ${results.skipped.filter((row) => row?.reason === "unchanged-since-baseline").length} unchanged maps kept`
        : "") +
      (other.length ? `; ${other.length} failed (first: ${other[0].message})` : "") +
      (jobError ? `; AMBA was not told the job finished: ${jobError.message}` : ""),
  };
}

/** GM entry point: pick up, resolve packs, create documents, report back. */
export async function publishJob(handle, maybeToken, env = {}) {
  const game = env.game ?? globalThis.game;
  if (game?.user && game.user.isGM === false) throw new Error("Only a GM can publish AMBA jobs");
  const parsed = parseJobHandle(handle, maybeToken);
  const { jobId, token } = parsed;
  const baseUrl = env.baseUrl ?? parsed.baseUrl ?? game?.settings?.get?.("amba-bridge", "ambaBaseUrl");
  if (!baseUrl) throw new Error("Set the AMBA base URL in amba-bridge module settings first");
  const fullEnv = {
    game,
    Scene: env.Scene ?? foundryDocumentClass(env, "Scene"),
    Actor: env.Actor ?? foundryDocumentClass(env, "Actor"),
    Folder: env.Folder ?? foundryDocumentClass(env, "Folder"),
    JournalEntry: env.JournalEntry ?? foundryDocumentClass(env, "JournalEntry"),
    Item: env.Item ?? foundryDocumentClass(env, "Item"),
    RollTable: env.RollTable ?? foundryDocumentClass(env, "RollTable"),
    Combat: env.Combat ?? foundryDocumentClass(env, "Combat"),
    ChatMessage: env.ChatMessage ?? foundryDocumentClass(env, "ChatMessage"),
    fromUuid: foundryFromUuid(env),
    baseUrl,
    pf2BaseUrl: env.pf2BaseUrl ?? game?.settings?.get?.("amba-bridge", "pf2SearchBaseUrl") ?? "http://localhost:3333",
    moduleId: env.moduleId,
    ...env,
  };
  if (typeof fullEnv.Item?.create !== "function") fullEnv.Item = foundryDocumentClass(fullEnv, "Item");
  if (fullEnv.makeTokenArt === undefined) {
    fullEnv.makeTokenArt = Boolean(game?.settings?.get?.("amba-bridge", "makeTokenArt"));
  }
  if (fullEnv.importPcTokens === undefined) {
    fullEnv.importPcTokens = Boolean(game?.settings?.get?.("amba-bridge", "importPcTokens"));
  }
  if (fullEnv.overwriteFoundry === undefined) {
    fullEnv.overwriteFoundry = Boolean(game?.settings?.get?.("amba-bridge", "overwriteFoundry"));
  }
  if (!fullEnv.confirmCreatureRefresh && game?.user?.isGM && typeof globalThis.confirm === "function") {
    fullEnv.confirmCreatureRefresh = ({ actorName, source, preview }) => globalThis.confirm(
      ["Review AMBA creature mechanics refresh", actorName + "  " + source,
       ...preview, "Current HP, conditions, token positions and foreign Items are retained. Apply?"].join("\n")
    );
  }
  const progress = typeof fullEnv.onProgress === "function" ? fullEnv.onProgress : () => {};
  progress("Fetching job from AMBA and indexing PF2e packs");
  const job = await (env.prepare ?? preparePublishJob)(baseUrl, jobId, token, game);
  if (env.prepare) warnPublishCompatibility(job, game);
  if (job?.kind === "collect-positions") {
    const collected = collectTokenPositions(job, fullEnv);
    try {
      await reportJobComplete(baseUrl, jobId, token, collected, env.fetch ?? globalThis.fetch);
    } catch (err) {
      collected.errors.push({ candidateId: "job", message: err instanceof Error ? err.message : String(err) });
    }
    return collected;
  }
  if (!fullEnv.moduleId) fullEnv.moduleId = job?.manifest?.source?.moduleId;
  let unchangedMaps = [];
  if (!fullEnv.stagedPathFor) {
    const skipCount = job?.manifest?.replaceSceneBackground ? 0 : (job?.manifest?.candidates ?? []).filter((candidate) => candidate.kind === "map" && candidate.media?.skipMedia && !fullEnv.replaceSceneBackground).length;
    progress(skipCount ? `Skipping ${skipCount} unchanged map${skipCount === 1 ? "" : "s"}` : "Downloading maps");
    const staged = await stagePublishAssets(job, fullEnv);
    unchangedMaps = staged.skipped ?? [];
    fullEnv.stagedPathFor = (id) => staged.get(id);
    fullEnv.stagedJournalSrc = (src) => staged.journalImages?.get(src);
    fullEnv.mapWarnings = staged.warnings ?? [];
  }
  const results = await publishPreparedJob(job, fullEnv);
  for (const row of unchangedMaps) results.skipped.push(row);
  if (game?.user?.isGM && typeof game.settings?.set === "function") {
    const { saveReadAloudPickup } = await import("./narration.mjs");
    await saveReadAloudPickup(game, { baseUrl, jobId, token });
  }
  progress("Reporting back to AMBA");
  if (!results.errors.length && job?.manifest?.source?.moduleId && typeof game?.settings?.set === "function") {
    await game.settings.set("amba-bridge", "lastSuccessfulPublish", {
      moduleId: job.manifest.source.moduleId,
      jobId,
      updateMode: job.manifest.updateMode === "smart" ? "smart" : "publish",
      at: new Date().toISOString(),
    });
  }
  try {
    await reportJobComplete(baseUrl, jobId, token, results, env.fetch ?? globalThis.fetch);
  } catch (err) {
    results.errors.push({ candidateId: "job", message: err instanceof Error ? err.message : String(err) });
  }
  return results;
}


