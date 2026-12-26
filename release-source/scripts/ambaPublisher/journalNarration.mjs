import { getNarrationState, setNarrationPlaybackVolume, startNarration, stopNarration } from "./narration.mjs";
import { narrationArtSource, postReadAloudChat } from "./chatPush.mjs";
import { fullerJournalTitle } from "./journalText.mjs";
import { installLinkedNpcControls } from "./linkedNpcJournal.mjs";

const SCOPE = "amba-bridge";
const BUTTON = ".amba-journal-narration";
const CHAT_BUTTON = ".amba-journal-chat-push";
const VOLUME = ".amba-journal-narration-volume";
const VOICE = ".amba-journal-narration-voice";
let voiceGroup = 0;
const HEADING = "h1,h2,h3,h4,h5,h6";
const MARKED = ".read-aloud,.readaloud,.read-aloud-box,.descriptive,.amba-read-aloud-body";
const PRIVATE = ".gm-note,.gm-only,.secret,.spoiler,.gm-guidance,.private,.sidebar,.rules-note,.map-note,.stat-block,.aon-stat-block,.skill-challenge,.artifact--challenge,.pf2e-journal-rolls,[data-gm-only='true'],[data-visibility='gm'],[data-audience='gm'],[hidden],[aria-hidden='true']:not(i):not(svg),details:not([open]),nav,.journal-sidebar,.journal-page-header,.window-header,.window-footer";
const UI = BUTTON + "," + VOLUME + "," + VOICE + ",button,script,style,noscript,img,svg,i[class*='fa-'],.action-glyph,.inline-roll,.dice-roll";
const EDIT = '[contenteditable]:not([contenteditable="false"]),.ProseMirror,.tox,textarea,.journal-page-editor,form.journal-page-edit';
const PAGE = "article[data-page-id],.journal-entry-page[data-page-id],.journal-page[data-page-id]";
const CONTENT = ".journal-page-content,.journal-page-text,.editor-content,.journal-page-body";
const bindings = new WeakMap();

const flags = doc => doc?.flags?.[SCOPE] ?? {};
function privateDocument(doc) {
  const f = flags(doc);
  return f.kind === "gm-journal" || f.kind === "npc-private-notes" || f.gmOnly === true || f.rollTableGuidance === true ||
    [f.source, f.ambaId].some(value => /:gm(?:$|[:-])/i.test(String(value ?? ""))) ||
    /(?:\(GM\)\s*$|^\[PRIVATE GM\]|^GM(?:\s+Notes?|\s+Guidance)?$)/i.test(String(doc?.name ?? ""));
}
function unsafe(el) {
  if (!el || el.closest?.(PRIVATE + "," + EDIT)) return true;
  for (let node = el; node; node = node.parentElement) {
    if (node.style?.display === "none" || ["hidden", "collapse"].includes(node.style?.visibility)) return true;
    if (node.isConnected) {
      const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
      if (style?.display === "none" || ["hidden", "collapse"].includes(style?.visibility)) return true;
    }
  }
  return false;
}
function unsafeDescendant(el) {
  if (el.querySelector(PRIVATE + "," + EDIT + "," + PAGE)) return true;
  return Array.from(el.querySelectorAll("*")).some(node => !node.closest(UI) && unsafe(node));
}
function eligiblePage(page, entry) {
  return page && entry && !privateDocument(entry) && !privateDocument(page) &&
    (!page.type || page.type === "text");
}
function plainText(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll(UI).forEach(n => n.remove());
  clone.querySelectorAll("br").forEach(n => n.replaceWith(" "));
  clone.querySelectorAll("p,div,li,blockquote").forEach(n => n.append(" "));
  return String(clone.textContent ?? "")
    .replace(/@(UUID|Compendium|Embed|Check|Damage|Template|Localize)\[[^\]]*\](?:\{([^}]*)\})?/g, (_m, _type, label) => label ?? "")
    .replace(/\[\[[^\]]*\]\](?:\{([^}]*)\})?/g, (_m, label) => label ?? "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ").trim();
}
function readHeading(el) {
  return el?.matches?.(HEADING) && /^read[ -]?aloud(?:\s*(?:[:—–-])\s*.+)?$/i.test(plainText(el));
}
function privateLead(el) {
  const label = /^(?:GM(?:\s+(?:notes?|guidance|only|information))?|game\s*master|secret|spoiler|development|tactics|treasure|hazards?|skill checks?|(?:encounter )?mechanics|creatures?|rolls|XP)(?:\s*[:—–-]|\s*$)/i;
  const lead = el.firstElementChild;
  return label.test(plainText(el)) || (lead?.matches("strong,b") && label.test(plainText(lead)));
}
function safeBody(el) {
  return !unsafe(el) && !unsafeDescendant(el) && !privateLead(el);
}
function proseText(el) {
  if (!safeBody(el) || el.querySelector(HEADING + ",table,form,pre,code")) return "";
  if (Array.from(el.querySelectorAll("p,li,blockquote")).some(privateLead)) return "";
  return plainText(el);
}
function blockText(el) {
  if (!safeBody(el) || el.querySelector("table,form,pre,code")) return "";
  // A marker cannot authorize a second section or an unmarked private/mechanical
  // subheading. Reject ambiguous mixed blocks rather than flattening their text.
  const headings = Array.from(el.querySelectorAll(HEADING));
  if (headings.some(h => h !== el.firstElementChild || privateLead(h))) return "";
  if (Array.from(el.querySelectorAll("p,li")).some(privateLead)) return "";
  const clone = el.cloneNode(true);
  // A marked container can have its own title. Do not speak the title or other headings.
  clone.querySelectorAll(HEADING).forEach(h => h.remove());
  return plainText(clone);
}

function headingLevel(el) {
  const match = /^H([1-6])$/.exec(el?.tagName ?? "");
  return match ? Number(match[1]) : 0;
}

/** One track per marked container or contiguous marked paragraphs. Legacy named
 * headings on AMBA exports accept immediately following sibling paragraphs and
 * prose under a deeper subsection ("Initial Impression" under "Read Aloud").
 * A heading at the same level or higher, a private heading, or a non-prose
 * element is a hard boundary. Never traverse other pages or search a surrounding
 * journal for missing text. */
export function findJournalPassages(root, { allowHeadings = false } = {}) {
  if (!root?.querySelectorAll || unsafe(root)) return [];
  const found = [], consumed = new Set();
  const withinPage = el => el.closest(PAGE) === root.closest(PAGE);
  const add = (anchor, nodes, text) => {
    nodes.forEach(n => consumed.add(n));
    if (!text || text.length > 12000) return;
    found.push({ anchor, text, nodes });
  };
  const following = (first, markedOnly, throughLevel = 0) => {
    const nodes = [];
    for (let node = first; node; node = node.nextElementSibling) {
      if (!withinPage(node)) break;
      if (node.matches(HEADING)) {
        if (markedOnly || !throughLevel || headingLevel(node) <= throughLevel ||
            privateLead(node) || readHeading(node) || unsafe(node)) break;
        continue;
      }
      if (!node.matches("p,blockquote") || !safeBody(node) || node.querySelector(HEADING + ",table,form,pre,code") ||
          Array.from(node.querySelectorAll("p,li,blockquote")).some(privateLead) ||
          (markedOnly && !node.matches(MARKED))) break;
      nodes.push(node);
    }
    return nodes;
  };
  for (const heading of root.querySelectorAll(HEADING)) {
    if (!withinPage(heading) || !readHeading(heading) || unsafe(heading) || unsafeDescendant(heading) || heading.closest(MARKED)) continue;
    const next = heading.nextElementSibling;
    if (!next || !withinPage(next)) continue;
    if (next.matches(MARKED) && !next.matches("p,blockquote")) {
      add(heading, [next], blockText(next));
      continue;
    }
    const explicit = next.matches(MARKED);
    if (!explicit && !allowHeadings) continue;
    const nodes = following(next, explicit, headingLevel(heading));
    // A mixed unmarked/marked run is ambiguous: let explicit markers stand alone.
    if (!explicit && nodes.some(node => node.matches(MARKED))) continue;
    add(heading, nodes, nodes.map(proseText).filter(Boolean).join("\n\n"));
  }
  for (const el of root.querySelectorAll(MARKED)) {
    if (!withinPage(el) || consumed.has(el) || unsafe(el) || el.parentElement?.closest(MARKED)) continue;
    if (el.matches("p,blockquote")) {
      const nodes = following(el, true).filter(node => !consumed.has(node));
      add(el, nodes, nodes.map(proseText).filter(Boolean).join("\n\n"));
    } else if (!el.matches(HEADING) && !Array.from(el.querySelectorAll(HEADING)).some(h => h !== el.firstElementChild)) {
      const heading = el.firstElementChild;
      add(readHeading(heading) ? heading : el, [el], blockText(el));
    }
  }
  // Stable order matters for active buttons across overlapping render hooks.
  return found.sort((a,b) => a.anchor === b.anchor ? 0 :
    a.anchor.compareDocumentPosition(b.anchor) & 4 ? -1 : 1);
}

function rootElement(app, html) {
  return html?.querySelectorAll ? html : html?.[0]?.querySelectorAll ? html[0] :
    app?.element?.querySelectorAll ? app.element : app?.element?.[0];
}
function contentFor(root, expectedPageId) {
  // Require a unique recognized body, never fall back to sheet chrome.
  // A standalone page sheet may wrap its body in a matching page article.
  const candidates = root.matches?.(CONTENT) ? [root] : Array.from(root.querySelectorAll(CONTENT));
  const outer = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
  if (outer.length !== 1 || outer[0].querySelector(PAGE)) return null;
  const renderedId = outer[0].closest("[data-page-id]")?.dataset.pageId;
  return renderedId && renderedId !== expectedPageId ? null : outer[0];
}
function pageScopes(app, root) {
  const doc = app?.document ?? app?.object;
  if (!doc || app?.mode === "edit" || !root?.querySelectorAll || unsafe(root)) return [];
  if (doc.documentName === "JournalEntryPage") {
    if (!eligiblePage(doc, doc.parent)) return [];
    const content = contentFor(root, doc.id);
    if (!content) return [];
    return [{ page: doc, entry: doc.parent, root: content }];
  }
  if (doc.documentName !== "JournalEntry" || privateDocument(doc)) return [];
  const rows = [...(root.matches?.(PAGE) ? [root] : []), ...root.querySelectorAll(PAGE)];
  return rows.filter(el => !el.parentElement?.closest(PAGE)).flatMap(el => {
    const page = doc.pages?.get?.(el.dataset.pageId) ?? doc.pages?.contents?.find(p => p.id === el.dataset.pageId);
    const content = contentFor(el, el.dataset.pageId);
    return eligiblePage(page, doc) && content && (!page.parent || page.parent.id === doc.id)
      ? [{ page, entry: doc, root: content }] : [];
  });
}
function pageHtml(page) {
  const text = page?.text;
  if (typeof text === "string") return text;
  if (text && typeof text === "object" && typeof text.content === "string") return text.content;
  return "";
}

function journalPageList(entry) {
  const pages = entry?.pages?.contents ?? Array.from(entry?.pages?.values?.() ?? []);
  return [...pages].sort((a, b) => (Number(a?.sort) || 0) - (Number(b?.sort) || 0));
}

/** Read-aloud ordinal across earlier player text pages in the same journal, then this page. */
export function narrationOrdinal(entry, page, localIndex) {
  let prior = 0;
  const allowHeadings = Boolean(flags(entry).ambaId || flags(page).source);
  for (const candidate of journalPageList(entry)) {
    if (candidate === page || (candidate?.id && candidate.id === page?.id)) break;
    if (candidate?.type && candidate.type !== "text") continue;
    if (privateDocument(candidate)) continue;
    const html = pageHtml(candidate).trim();
    if (!html || typeof document === "undefined") continue;
    const holder = document.createElement("div");
    holder.innerHTML = html;
    prior += findJournalPassages(holder, { allowHeadings }).length;
  }
  return prior + (Number(localIndex) || 0);
}

function artNameFor(pageName, ordinal) {
  const suffix = ordinal === 0 ? "Art" : `Art ${ordinal + 1}`;
  const split = String(pageName ?? "").lastIndexOf(" — ");
  return split > 0 ? [String(pageName).slice(0, split) + " — " + suffix] : [suffix];
}

function pageKeyMatches(candidate, ordinal) {
  const key = flags(candidate).pageKey;
  if (typeof key !== "string") return false;
  if (ordinal === 0) return /:background-art$/.test(key);
  return key.endsWith(`:background-art:${ordinal + 1}`);
}

/** Only explicit artwork in the current passage, or the background image at this read-aloud ordinal.
 * Never guess between multiple images or traverse a GM companion journal. */
export function journalNarrationArt(passage, page, entry, ordinal = 0) {
  if (!passage || !eligiblePage(page, entry)) return null;
  const inline = [...new Set(passage.nodes.flatMap(node => [
    ...(node.matches?.("img") ? [node] : []), ...node.querySelectorAll("img"),
  ]).filter(img => !unsafe(img)).map(img => narrationArtSource(img.getAttribute("src"))).filter(Boolean))];
  if (inline.length === 1) return { src: inline[0], title: page.name || entry.name };
  // Depending on whether Foundry rendered an embedded page or the whole
  // journal, the AMBA identity can be stamped on either document. Accept
  // either location, but never fall back to unrelated journals.
  if (inline.length > 1 || !(flags(entry).ambaId || flags(page).ambaId)) return null;
  const pages = entry.pages?.contents ?? Array.from(entry.pages?.values?.() ?? []);
  const sameEntry = candidate => candidate.type === "image" && !privateDocument(candidate) &&
    (!candidate.parent || candidate.parent.id === entry.id);
  const keyed = pages.filter(candidate => sameEntry(candidate) && pageKeyMatches(candidate, ordinal));
  const names = artNameFor(page.name, ordinal);
  const candidates = keyed.length ? keyed : pages.filter(candidate => sameEntry(candidate) && names.includes(candidate.name));
  if (candidates.length !== 1) return null;
  const src = narrationArtSource(candidates[0].src);
  return src ? { src, title: page.name || entry.name } : null;
}

function removeControl(button) {
  const bound = bindings.get(button);
  bound?.voice?.remove();
  bound?.volume?.remove();
  button.parentElement?.querySelector(CHAT_BUTTON)?.remove();
  button.remove();
}

function makeVolumeControl(doc, game) {
  const label = doc.createElement("label");
  label.className = VOLUME.slice(1);
  label.title = "Narration volume";
  const input = doc.createElement("input");
  input.type = "range";
  input.min = "0";
  input.max = "1";
  input.step = "0.05";
  input.value = String(game.settings?.get?.(SCOPE, "narrationVolume") ?? 0.85);
  input.setAttribute("aria-label", "Narration volume");
  input.addEventListener("pointerdown", event => event.stopPropagation());
  input.addEventListener("input", () => {
    const volume = Number(input.value);
    void game.settings?.set?.(SCOPE, "narrationVolume", volume);
    setNarrationPlaybackVolume(volume);
  });
  label.append("Vol", input);
  label.addEventListener("click", event => event.stopPropagation());
  return label;
}

const READ_ALOUD_LABEL = /^read[ -]?aloud(?:\s*[:—–-]\s*.+)?$/i;

function directSectionHeadings(node) {
  return Array.from(node.children).filter(child => /^H[1-4]$/i.test(child.tagName) ||
    /\bsection-title\b/.test(String(child.className)) ||
    /\bnarrative-title\b/.test(String(child.className)));
}

function passageChatTitle(anchor) {
  if (!anchor?.closest) return "";
  let node = anchor;
  while (node) {
    const narrativeTitle = node.getAttribute?.("data-amba-narrative-title")?.trim();
    if (narrativeTitle) return narrativeTitle.replace(/\s+/g, " ").trim();
    if (node !== anchor) {
      for (const heading of directSectionHeadings(node)) {
        if (anchor.contains(heading)) continue;
        const text = String(heading.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text && !READ_ALOUD_LABEL.test(text)) return text;
      }
    }
    node = node.parentElement;
  }
  return "";
}

function makeChatButton(doc, current, title, art) {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = CHAT_BUTTON.slice(1);
  button.innerHTML = '<i class="fa-solid fa-comment" aria-hidden="true"></i>';
  button.title = "Push this read-aloud passage to Foundry chat";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    const text = current();
    if (!text) return;
    button.disabled = true;
    const image = art?.();
    void postReadAloudChat({
      id: `journal-chat:${title.key}`,
      title: title.text,
      text,
      ...(image?.src ? { imageUrl: image.src, imageFirst: true } : {}),
    }, undefined, { includeGm: true })
      .catch(err => console.warn("amba-bridge | push to chat", err))
      .finally(() => { button.disabled = false; });
  });
  return button;
}

function makeVoiceControl(doc, game) {
  const group = doc.createElement("span");
  group.className = VOICE.slice(1);
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Narration voice");
  group.style.cssText = "display:inline-flex;gap:0.35em;align-items:center;margin-inline:0.4em;font-size:0.8em;vertical-align:middle";
  const name = "amba-narration-voice-" + (++voiceGroup);
  const saved = game.settings?.get?.(SCOPE, "narrationVoiceId");
  const exportGender = game.settings?.get?.(SCOPE, "narrationDefaultGender");
  const exportAccent = game.settings?.get?.(SCOPE, "narrationDefaultAccent");
  const male = exportGender === "male" || (exportGender !== "female" && ["storyteller-male", "en-US-GuyNeural", "en-US-AndrewNeural", "en-GB-RyanNeural"].includes(saved));
  const accent = ["us", "british", "australian"].includes(exportAccent)
    ? exportAccent
    : saved?.startsWith?.("en-GB-") ? "british" : saved?.includes?.("storyteller") ? "australian" : "us";
  const addRadios = (kind, options, selected) => {
    for (const [value, short, full] of options) {
    const label = doc.createElement("label");
    label.style.cssText = "display:inline-flex;align-items:center;gap:0.15em;cursor:pointer";
    const input = doc.createElement("input");
    input.type = "radio";
    input.name = name + "-" + kind;
    input.dataset.voiceGroup = kind;
    input.value = value;
    input.checked = value === selected;
    input.setAttribute("aria-label", full);
    input.style.margin = "0";
    label.title = full;
    label.append(input, short);
    group.append(label);
    }
  };
  addRadios("gender", [["male", "M", "Male voice"], ["female", "F", "Female voice"]], male ? "male" : "female");
  addRadios("accent", [["us", "US", "US accent"], ["australian", "Aus", "Australian accent"], ["british", "UK", "British accent"]], accent);
  group.addEventListener("click", event => event.stopPropagation());
  return group;
}

function label(game, key, fallback) {
  const value = game?.i18n?.localize?.("AMBA_BRIDGE." + key);
  return value && value !== "AMBA_BRIDGE." + key ? value : fallback;
}
function paint(button, state, game) {
  const own = state.key === bindings.get(button)?.key && state.status !== "idle";
  const busy = state.status === "generating";
  button.disabled = busy && !own;
  for (const radio of bindings.get(button)?.voice?.querySelectorAll("input") ?? []) radio.disabled = own || busy;
  const title = own ? (busy ? label(game,"NarrationCancel","Cancel narration") : label(game,"NarrationStop","Stop narration")) :
    label(game,"NarrationPlay","Read aloud to all players (right-click for voice and speed)");
  button.title = title;
  button.setAttribute("aria-label", title);
  button.setAttribute("aria-pressed", String(own));
  button.setAttribute("aria-busy", String(own && busy));
  const icon = button.firstElementChild;
  if (icon) icon.className = "fa-solid " + (own ? (busy ? "fa-spinner fa-spin" : "fa-stop") : "fa-volume-high");
}
export function refreshJournalNarration(root, state = getNarrationState(), game = globalThis.game) {
  for (const button of root?.querySelectorAll?.(BUTTON) ?? []) {
    const binding = bindings.get(button);
    if (!binding) continue;
    if (!game?.user?.isGM || !binding.current()) removeControl(button);
    else paint(button, state, game);
  }
}

export function installJournalNarration(app, html, env = {}) {
  const game = env.game ?? globalThis.game;
  const root = rootElement(app, html);
  if (!root?.querySelectorAll) return 0;
  const scopes = game?.user?.isGM ? pageScopes(app, root) : [];
  // Remove stale controls even if the entire page is now private or in edit mode.
  for (const button of root.querySelectorAll(BUTTON)) {
    if (bindings.has(button) && (!scopes.some(scope => scope.root.contains(button)) || !bindings.get(button).current())) removeControl(button);
  }
  if (!game?.user?.isGM) return 0;
  const state = env.getState ?? getNarrationState;
  const start = env.start ?? startNarration;
  const stop = env.stop ?? stopNarration;
  let count = 0;
  for (const scope of scopes) {
    const options = { allowHeadings: Boolean(flags(scope.entry).ambaId || flags(scope.page).source) };
    const id = scope.page.uuid ?? (scope.entry.id && scope.page.id ? scope.entry.id + ":" + scope.page.id : null);
    if (!id || unsafe(scope.root)) continue;
    const tracks = () => findJournalPassages(scope.root, options);
    const passages = tracks();
    for (const old of scope.root.querySelectorAll(BUTTON)) {
      if (bindings.has(old) && !passages.some(passage => passage.anchor === old.parentElement)) removeControl(old);
    }
    for (const [index, passage] of passages.entries()) {
      const anchor = passage.anchor;
      const key = "journal:" + id + ":" + index;
      const existing = Array.from(anchor.children).find(child => child.matches(BUTTON));
      if (existing && bindings.get(existing)?.key === key) {
        paint(existing, state(), game);
        continue;
      }
      if (existing) removeControl(existing);
      const button = anchor.ownerDocument.createElement("button");
      button.type = "button";
      button.className = BUTTON.slice(1);
      const icon = anchor.ownerDocument.createElement("i");
      icon.setAttribute("aria-hidden", "true");
      button.replaceChildren(icon);
      const current = () => {
        if (!game.user?.isGM || app?.mode === "edit" || !eligiblePage(scope.page, scope.entry) || unsafe(anchor) ||
            !scope.root.contains(anchor) || !anchor.contains(button) ||
            !pageScopes(app, root).some(candidate => candidate.page === scope.page && candidate.root === scope.root)) return null;
        const now = tracks()[index];
        return now?.anchor === anchor ? now.text : null;
      };
      const voice = makeVoiceControl(anchor.ownerDocument, game);
      const volume = makeVolumeControl(anchor.ownerDocument, game);
      const art = () => journalNarrationArt(
        tracks()[index],
        scope.page,
        scope.entry,
        narrationOrdinal(scope.entry, scope.page, index),
      );
      const chatButton = makeChatButton(anchor.ownerDocument, current, {
        key,
        text: passageChatTitle(passage.anchor) || fullerJournalTitle(scope.entry?.name, scope.page?.name) || "Read aloud",
      }, art);
      bindings.set(button, { key, current, voice, volume });
      const invoke = (event, chooseVoice) => {
        event.preventDefault();
        event.stopPropagation();
        const text = current();
        if (!text) return;
        const active = state();
        if (active.key === key && active.status !== "idle") { stop(); return; }
        if (active.status === "generating") return;
        const wasConnected = anchor.isConnected;
        // Speaker plays audio only. Artwork and chat stay on the chat button.
        void start(text, {
          key,
          chooseVoice,
          voiceGender: voice.querySelector("input[data-voice-group='gender']:checked")?.value,
          voiceAccent: voice.querySelector("input[data-voice-group='accent']:checked")?.value,
          validate: () => (!wasConnected || anchor.isConnected) && current() === text,
        });
      };
      button.addEventListener("click", event => invoke(event, event.shiftKey));
      button.addEventListener("contextmenu", event => invoke(event, true));
      anchor.append(button, volume, chatButton, voice);
      paint(button, state(), game);
      count++;
    }
  }
  installLinkedNpcControls(app, root, { game });
  return count;
}

export function registerJournalNarrationHooks(hooks = globalThis.Hooks) {
  if (!hooks?.on) return;
  for (const name of ["renderJournalEntrySheet","renderJournalSheet","renderJournalEntryPageSheet",
    "renderJournalEntryPageHTMLSheet","renderJournalTextPageSheet","renderJournalPageSheet","renderApplicationV2"]) {
    hooks.on(name, (app, html) => installJournalNarration(app, html));
  }
  hooks.on("ambaBridgeNarrationState", state => refreshJournalNarration(globalThis.document, state));
  for (const name of ["updateUser", "updateJournalEntry", "updateJournalEntryPage"]) {
    hooks.on(name, () => refreshJournalNarration(globalThis.document));
  }
}
