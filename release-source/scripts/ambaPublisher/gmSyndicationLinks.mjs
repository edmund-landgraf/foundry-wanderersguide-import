// The shareable journal stores only a harmless matching class, never a designer
// token. Look up the destination in the separately permissioned GM companion.
// Do not put the designer URL into the rendered anchor or editor DOM: a click
// opens it directly, so saving or copying a player page cannot persist the URL.
const SCOPE = "amba-bridge";
const MARKER = /^amba-synd-ref-[a-f0-9]{32}$/;
const SELECTOR = '[class*="amba-synd-ref-"]';
const bound = new WeakSet();

function flags(doc) {
  return doc?.flags?.[SCOPE] ?? {};
}
function rows(collection) {
  return Array.isArray(collection) ? collection : collection?.contents ?? [];
}
function isPrivate(doc) {
  const ownership = doc?.ownership;
  return ownership?.default === 0 && Object.values(ownership).every(level => typeof level === "number" && level <= 0);
}
function markerFor(element) {
  const matches = Array.from(element.classList ?? []).filter(name => MARKER.test(name));
  return matches.length === 1 ? matches[0] : null;
}
function designerNodeUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        !/^\/syndicate\/[A-Za-z0-9_-]+\/n\/[0-9a-f-]{36}$/i.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}
function journalEntry(app) {
  const document = app?.document ?? app?.object;
  if (document?.documentName === "JournalEntryPage") return document.parent;
  return document?.documentName === "JournalEntry" ? document : null;
}

/** GM-only: never inspect private journal collections in a player session. */
export function privateSyndicationDestinations(entry, game, document) {
  const result = new Map();
  if (!game?.user?.isGM || !document?.createElement) return result;
  const source = flags(entry);
  if (!source.moduleId || !source.ambaId || source.kind === "gm-journal") return result;
  const companions = rows(game.journal).filter(doc => {
    const candidate = flags(doc);
    return candidate.kind === "gm-journal" && candidate.moduleId === source.moduleId &&
      candidate.ambaId === source.ambaId + ":gm" && isPrivate(doc);
  });
  if (companions.length !== 1) return result;
  const conflicts = new Set();
  for (const page of rows(companions[0].pages)) {
    // Old or externally modified permissions must not qualify as private.
    if (!isPrivate(page)) continue;
    if (!String(flags(page).pageKey ?? "").endsWith(":gm-links")) continue;
    const raw = page.text?.content;
    if (typeof raw !== "string") continue;
    const template = document.createElement("template");
    template.innerHTML = raw;
    for (const anchor of template.content.querySelectorAll("a" + SELECTOR)) {
      const marker = markerFor(anchor);
      const url = designerNodeUrl(anchor.getAttribute("href"));
      if (!marker || !url || conflicts.has(marker)) continue;
      if (result.has(marker) && result.get(marker) !== url) {
        result.delete(marker);
        conflicts.add(marker);
      } else result.set(marker, url);
    }
  }
  return result;
}

function editing(element) {
  return Boolean(element.closest('[contenteditable]:not([contenteditable="false"]), .editor-content.ProseMirror, .tox, textarea, .journal-page-editor, form.journal-page-edit'));
}

/** Bind GM-only navigation to rendered links. No document or flag writes. */
export function installGmSyndicationLinks(app, html, env = {}) {
  const game = env.game ?? globalThis.game;
  if (!game?.user?.isGM) return 0;
  const root = html?.[0] ?? html ?? app?.element;
  const entry = journalEntry(app);
  if (!entry || !root?.querySelectorAll || app?.mode === "edit") return 0;
  const document = root.ownerDocument ?? globalThis.document;
  const destinations = privateSyndicationDestinations(entry, game, document);
  if (!destinations.size) return 0;
  let count = 0;
  for (let element of root.querySelectorAll(SELECTOR)) {
    const marker = markerFor(element);
    if (!marker || !destinations.has(marker) || editing(element)) continue;
    if (element.tagName === "SPAN") {
      const anchor = document.createElement("a");
      anchor.className = element.className;
      anchor.setAttribute("href", "#");
      anchor.setAttribute("title", "Open GM reference");
      while (element.firstChild) anchor.appendChild(element.firstChild);
      element.replaceWith(anchor);
      element = anchor;
    }
    if (element.tagName !== "A" || bound.has(element)) continue;
    bound.add(element);
    const open = event => {
      if (event.type === "auxclick" && event.button !== 1) return;
      if (!game.user?.isGM || editing(element)) return;
      // Re-read on click so republishing/revoking a companion cannot leave a
      // stale captured bearer token in a handler.
      const href = privateSyndicationDestinations(entry, game, document).get(marker);
      if (!href) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!syndicationOpensInFoundry(game)) {
        (env.open ?? globalThis.window?.open?.bind(globalThis.window))?.(href, "_blank", "noopener,noreferrer");
        return;
      }
      void presentSyndicationFromUrl(href, env);
    };
    element.addEventListener("click", open, true);
    element.addEventListener("auxclick", open, true);
    count++;
  }
  return count;
}

/** Default on. Only an explicit false uses the external browser. */
export function syndicationOpensInFoundry(game) {
  return game?.settings?.get?.("amba-bridge", "openSyndicationInFoundry") !== false;
}

/** Article fragment from a node-only syndicate page. Drops embeds the journal window cannot show. */
export function articleHtmlFromSyndicationPage(html, pageUrl) {
  const raw = typeof html === "string" ? html : "";
  const document = globalThis.DOMParser ? new DOMParser().parseFromString(raw, "text/html") : null;
  const content = document?.querySelector?.(".synd-content");
  if (!content) return { title: "", html: "" };
  let base = null;
  try { base = new URL(pageUrl); } catch { base = null; }
  for (const el of content.querySelectorAll("[src], [href]")) {
    for (const attr of ["src", "href"]) {
      const value = el.getAttribute(attr);
      if (!value || value.startsWith("#") || /^(https?:|mailto:|data:)/i.test(value)) continue;
      if (!base) continue;
      try { el.setAttribute(attr, new URL(value, base).href); } catch { /* leave unresolved */ }
    }
  }
  content.querySelectorAll("iframe, script, style, link, object").forEach(node => node.remove());
  const heading = content.querySelector("h1, h2")?.textContent?.trim();
  const title = heading || document.querySelector("title")?.textContent?.trim() || "Syndication";
  const css = [...document.querySelectorAll("style")].map(node => node.textContent || "").join("\n")
    .replace(/<\/style/gi, "")
    .replace(/expression\s*\(/gi, "")
    .replace(/javascript:/gi, "")
    .replace(/@import\b[^;]*;?/gi, "");
  return { title, html: content.innerHTML, css };
}

export async function presentSyndicationFromUrl(href, env = {}) {
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const notify = env.notify ?? globalThis.ui?.notifications?.warn?.bind(globalThis.ui?.notifications);
  const openExternal = env.open ?? globalThis.window?.open?.bind(globalThis.window);
  try {
    const response = await fetchImpl(href, { credentials: "omit" });
    if (!response?.ok) throw new Error("Syndication page unavailable");
    const page = articleHtmlFromSyndicationPage(await response.text(), href);
    const clean = env.cleanHTML ?? globalThis.foundry?.utils?.cleanHTML;
    const html = typeof clean === "function" ? String(clean(page.html) ?? "") : page.html;
    if (!html.trim()) throw new Error("Syndication page had no article");
    await (env.present ?? presentSyndicationArticle)({ title: page.title, html, css: page.css });
  } catch (error) {
    notify?.("Could not open the syndication page in Foundry. Opening the browser instead.");
    openExternal?.(href, "_blank", "noopener,noreferrer");
    return error;
  }
  return null;
}

export async function presentSyndicationArticle({ title, html, css = "" }, env = {}) {
  const foundry = env.foundry ?? globalThis.foundry;
  const Api = foundry?.applications?.api?.ApplicationV2;
  if (!Api) throw new Error("Foundry ApplicationV2 is required");
  const Win = class extends Api {
    static DEFAULT_OPTIONS = {
      window: { title: title || "Syndication" },
      position: { width: 760, height: 680 },
      classes: ["amba-synd-window"],
    };
    async _renderHTML() {
      const section = document.createElement("section");
      section.className = "amba-synd-article synd-content preview-root";
      section.style.display = "block";
      section.style.maxHeight = "calc(100vh - 7rem)";
      section.style.overflowX = "auto";
      section.style.overflowY = "auto";
      if (css) {
        const style = document.createElement("style");
        style.textContent = css;
        section.appendChild(style);
      }
      const fit = document.createElement("style");
      fit.textContent = [
        ".amba-synd-article.preview-root{display:block!important}",
        "body .amba-synd-article.synd-content table{width:100%!important;max-width:100%!important;min-width:0!important;table-layout:fixed!important}",
        "body .amba-synd-article.synd-content :is(th,td){min-width:0!important;max-width:none!important;white-space:normal!important;overflow-wrap:anywhere;word-break:break-word}",
      ].join("");
      section.appendChild(fit);
      const body = document.createElement("div");
      body.innerHTML = html;
      const backgroundUrls = [
        ...body.querySelectorAll("figure.synd-background-art img"),
      ]
        .map((img) => img.getAttribute("src")?.trim())
        .filter(Boolean);
      if (backgroundUrls.length) {
        section.setAttribute("data-foundry-background-art", JSON.stringify(backgroundUrls));
      }
      section.appendChild(body);
      return section;
    }
    _replaceHTML(result, content) {
      content.replaceChildren(result);
    }
  };
  return new Win().render({ force: true });
}
