import {
  createNarrativeImagePopout,
  gambitsImageViewerActive,
  gambitsImageViewerApi,
  nativeImagePopout,
  nativeImagePopoutAvailable,
  shareNarrativeImage,
} from "../handoutViewer.mjs";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeImageSrc(value) {
  const src = narrationArtSource(value);
  return src ? escapeHtml(src) : "";
}

/** Max width for clue/art thumbnails inside the Foundry chat log (full size opens via click popout). */
export const CHAT_IMAGE_DEFAULT_MAX_WIDTH = 280;

/** Title, then image and read-aloud in the requested order. Image comes first unless imageFirst is false. */
export function readAloudChatHtml(title, text, imageUrl, imageFirst = false) {
  const paragraphs = String(text ?? "")
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `<p>${escapeHtml(part).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const src = safeImageSrc(imageUrl);
  const label = escapeHtml(title || "Background art");
  const image = src
    ? `<a class="amba-chat-image-link" href="${src}"><img class="amba-chat-image" src="${src}" alt="${label}" title="Open full size"></a>`
    : "";
  const body = `<div class="amba-read-aloud-body">${paragraphs}</div>`;
  const ordered = imageFirst === true ? `${image}${body}` : `${body}${image}`;
  return `<div class="amba-read-aloud"><h2 class="amba-read-aloud-title">${escapeHtml(title || "Read aloud")}</h2>${ordered}</div>`;
}

function pickupUrl(baseUrl, pickup, worldUrl, suffix = "") {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  if (!pickup?.jobId || !pickup?.token || base !== String(pickup.baseUrl ?? "").replace(/\/+$/, "")) return null;
  let parsed;
  try { parsed = new URL(base); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const world = encodeURIComponent(String(worldUrl || globalThis.location?.origin || ""));
  return `${base}/api/foundry/chat-pushes${suffix}?jobId=${encodeURIComponent(pickup.jobId)}&world=${world}`;
}

async function requirePickupResponse(response) {
  if (!response.ok) {
    const error = new Error(`Chat pickup failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function pullReadAloudChats(baseUrl, pickup, fetchImpl = globalThis.fetch, worldUrl = "") {
  const url = pickupUrl(baseUrl, pickup, worldUrl);
  if (!url) return [];
  const body = await requirePickupResponse(await fetchImpl(url, {
    headers: { "x-amba-foundry-job-token": pickup.token }, cache: "no-store", redirect: "error",
  }));
  return Array.isArray(body?.pushes) ? body.pushes : [];
}

export async function acknowledgeReadAloudChat(baseUrl, pickup, push, fetchImpl = globalThis.fetch, worldUrl = "") {
  const url = pickupUrl(baseUrl, pickup, worldUrl, "/ack");
  if (!url || !push?.id || !push?.receipt) throw new Error("Missing read-aloud delivery credential");
  await requirePickupResponse(await fetchImpl(url, {
    method: "POST", headers: { "content-type": "application/json", "x-amba-foundry-job-token": pickup.token },
    body: JSON.stringify({ id: push.id, receipt: push.receipt }), redirect: "error",
  }));
}

/** Stable document flag persists through browser refresh. Check before re-posting a leased card. */
export function postedReadAloudChat(pushId, gameLike = globalThis.game) {
  if (!pushId) return null;
  const messages = gameLike?.messages?.contents ?? gameLike?.messages ?? [];
  return Array.from(messages).find((message) =>
    (message.getFlag?.("amba-bridge", "readAloudPushId") ?? message.flags?.["amba-bridge"]?.readAloudPushId) === pushId
  ) ?? null;
}

/**
 * Creates a public chat message. Empty whisper is Foundry's "Reveal to everyone".
 * If the world still whispers it to the GM, clear that so players see the card.
 */
function imageClickTarget(event) {
  const link = event.target?.closest?.("a.amba-chat-image-link");
  const img = event.target?.closest?.("img.amba-chat-image");
  const node = link || img;
  const card = node?.closest?.(".amba-read-aloud");
  if (!card) return null;
  const raw = link?.getAttribute?.("href") || img?.getAttribute?.("src") || "";
  if (!safeImageSrc(raw)) return null;
  const label = card.querySelector?.(".amba-read-aloud-title")?.textContent?.trim() || "";
  const afterMark = label.includes("--") ? label.slice(label.indexOf("--") + 2).trim() : label;
  return { src: raw.trim(), title: afterMark || "Background art" };
}

export const ART_POPOUT_TITLE_CHROME_HEIGHT = 40;
const ART_POPOUT_VIEWPORT_MARGIN = 48;

/** Max image area that fits in the browser viewport (title bar is added separately). */
export function viewportArtBounds(winLike = globalThis.window) {
  const vw = winLike?.innerWidth ?? 1920;
  const vh = winLike?.innerHeight ?? 1080;
  return {
    maxWidth: Math.max(320, vw - ART_POPOUT_VIEWPORT_MARGIN),
    maxHeight: Math.max(200, vh - ART_POPOUT_VIEWPORT_MARGIN - ART_POPOUT_TITLE_CHROME_HEIGHT),
  };
}

/** Scale down large art to fit the viewport while preserving aspect ratio. */
export function scaleArtDimensions(naturalWidth, naturalHeight, bounds = viewportArtBounds()) {
  const w = Number(naturalWidth);
  const h = Number(naturalHeight);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const scale = Math.min(1, bounds.maxWidth / w, bounds.maxHeight / h);
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/** Window size for a popout: fitted image pixels plus the title bar. */
export function artPopoutFrame(naturalWidth, naturalHeight, bounds = viewportArtBounds()) {
  const fitted = scaleArtDimensions(naturalWidth, naturalHeight, bounds);
  if (!fitted) return null;
  return {
    width: fitted.width,
    height: fitted.height + ART_POPOUT_TITLE_CHROME_HEIGHT,
  };
}

function measureArt(src) {
  return new Promise((resolve) => {
    const img = new globalThis.Image();
    img.onload = () => {
      resolve(img.naturalWidth > 0 && img.naturalHeight > 0
        ? artPopoutFrame(img.naturalWidth, img.naturalHeight)
        : null);
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/**
 * Size the popout and image so the full painting fits inside the modal.
 * Foundry otherwise stretches large images past the viewport.
 */
export function fitArtInPopout(popout, bounds = viewportArtBounds(), root = popout?.element) {
  const content = root?.querySelector?.(".window-content");
  const img = root?.querySelector?.("img");
  if (content) {
    content.style.overflow = "hidden";
    content.style.display = "flex";
    content.style.alignItems = "center";
    content.style.justifyContent = "center";
  }
  if (!img) return;
  let positioned = false;
  const apply = () => {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;
    const fitted = scaleArtDimensions(w, h, bounds);
    if (!fitted) return;
    img.style.setProperty("display", "block", "important");
    img.style.setProperty("width", `${fitted.width}px`, "important");
    img.style.setProperty("height", `${fitted.height}px`, "important");
    img.style.setProperty("max-width", "100%", "important");
    img.style.setProperty("max-height", "100%", "important");
    img.style.setProperty("object-fit", "contain", "important");
    const frame = artPopoutFrame(w, h, bounds);
    if (!positioned && frame && typeof popout.setPosition === "function") {
      positioned = true;
      popout.setPosition(frame);
    }
  };
  if (img.complete && img.naturalWidth) apply();
  else img.addEventListener("load", apply, { once: true });
}

/** Accept Foundry world-relative image paths as well as public HTTP(S) URLs. */
export function narrationArtSource(value) {
  const src = typeof value === "string" ? value.trim() : "";
  if (!src || /[\x00-\x1f\x7f\\]/.test(src) || src.startsWith("//") || src.startsWith("#") || src.startsWith("?")) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) {
    try {
      const url = new URL(src);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    } catch { return ""; }
  }
  return src;
}

/**
 * GM-only. shareImage opens the popout on other clients. includeGm also renders
 * that same ImagePopout on the GM, used when the GM pushed from AMBA or journal.
 * Walk-on journal pins leave includeGm off so the GM is not interrupted.
 */
export function shareReadAloudArt(target, gameLike = globalThis.game, options = {}) {
  if (!gameLike?.user?.isGM && options.allowPlayerHost !== true) return false;
  const src = narrationArtSource(target?.src);
  if (!src) return false;
  const title = String(target?.title || "Background art");
  // showTitle: players have no Journal permission for this image, but the label is already public.
  const players = typeof gameLike.users?.filter === "function"
    ? gameLike.users.filter((user) => user?.active && !user.isGM).map((user) => user.id)
    : undefined;
  const created = shareNarrativeImage({
    src,
    shareable: false,
    window: { title },
    title,
    showTitle: true,
    ...(players ? { users: players } : {}),
  }, gameLike);
  const popout = created.popout;
  if (!created.ok) return false;
  try {
    if (options.includeGm === true && typeof popout.render === "function") {
      void measureArt(src).then(async (frame) => {
        if (frame && typeof popout.setPosition === "function") popout.setPosition(frame);
        await popout.render({ force: true });
        if (created.fitNativeArt) fitArtInPopout(popout);
      }).catch((err) => console.warn("amba-bridge | narration artwork", err));
    }
    return true;
  } catch (err) {
    console.warn("amba-bridge | narration artwork", err);
    return false;
  }
}

export async function openReadAloudArt(target, { allowExternalFallback = false } = {}) {
  const src = narrationArtSource(target?.src);
  if (!src) return false;
  if (!nativeImagePopoutAvailable() && !gambitsImageViewerApi()) {
    if (allowExternalFallback) globalThis.open?.(src, "_blank", "noopener,noreferrer");
    return false;
  }
  const frame = await measureArt(src);
  const created = createNarrativeImagePopout({
    src, shareable: false,
    window: { title: String(target.title || "Background art") },
    ...(frame ? { position: frame } : {}),
  });
  const popout = created.popout;
  if (!popout) return false;
  await popout.render?.({ force: true });
  if (created.fitNativeArt) fitArtInPopout(popout);
  return true;
}

/**
 * Foundry shareImage popouts on players render without Bridge's openReadAloudArt path.
 * Fit any native ImagePopout after render (skip when Gambit's viewer owns layout).
 */
let narrativeArtPopoutFitInstalled = false;

export function installNarrativeArtPopoutFit(
  hooksLike = globalThis.Hooks,
  foundryLike = globalThis.foundry,
) {
  const Popout = nativeImagePopout(foundryLike);
  if (!Popout || typeof hooksLike?.on !== "function") return;
  if (narrativeArtPopoutFitInstalled) return;
  narrativeArtPopoutFitInstalled = true;
  hooksLike.on("renderApplicationV2", (app, element) => {
    if (!(app instanceof Popout)) return;
    if (gambitsImageViewerActive(globalThis.game)) return;
    fitArtInPopout(app, viewportArtBounds(), element ?? app.element);
  });
}

/** Foundry's chat log cancels normal link clicks, so open the full image ourselves. */
export function installChatImageClicks(doc = globalThis.document) {
  if (!doc?.addEventListener || doc.documentElement?.dataset?.ambaChatImageClicks) return;
  if (doc.documentElement) doc.documentElement.dataset.ambaChatImageClicks = "1";
  doc.addEventListener(
    "click",
    (event) => {
      const target = imageClickTarget(event);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      void openReadAloudArt(target, { allowExternalFallback: true }).catch(err =>
        console.warn("amba-bridge | artwork popout", err));
    },
    true,
  );
}

export async function postReadAloudChat(push, scene, options = {}) {
  const existing = postedReadAloudChat(push.id);
  if (existing) {
    if (existing.whisper?.length) await existing.update({ whisper: [] });
    return existing;
  }
  const content = readAloudChatHtml(push.title, push.text, push.imageUrl, push.imageFirst);
  const styles = globalThis.foundry?.CONST?.CHAT_MESSAGE_STYLES ?? globalThis.CONST?.CHAT_MESSAGE_STYLES ?? {};
  const ChatMessage = globalThis.foundry?.documents?.ChatMessage ?? globalThis.CONFIG?.ChatMessage?.documentClass;
  const sceneId = scene?.id ?? game.scenes?.active?.id ?? null;
  if (typeof ChatMessage?.create !== "function") throw new Error("Foundry ChatMessage API is unavailable");
  const message = await ChatMessage.create({
    content,
    style: styles.OTHER ?? styles.OOC ?? 0,
    whisper: [],
    flags: { "amba-bridge": { ...(push.id ? { readAloudPushId: push.id } : {}), readAloudText: String(push.text ?? ""), readAloudTitle: String(push.title ?? "") } },
    speaker: { alias: "Gamemaster", scene: sceneId },
  });
  if (!message) throw new Error("Foundry did not create a read-aloud chat message");
  if (message?.whisper?.length) await message.update({ whisper: [] });
  if (push.imageUrl) {
    shareReadAloudArt(
      { src: push.imageUrl, title: push.title || "Background art" },
      globalThis.game,
      { includeGm: options.includeGm === true },
    );
  }
  return message;
}
