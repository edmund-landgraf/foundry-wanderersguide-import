import { articleHtmlFromSyndicationPage, presentSyndicationArticle } from "./gmSyndicationLinks.mjs";
import { sanitizeJournalHtml } from "./journalText.mjs";

const SCOPE = "amba-bridge";
const PAGE_HREF = /\/p\/([0-9a-f-]{36})/i;

function rows(collection) {
  return Array.isArray(collection) ? collection : collection?.contents ?? [];
}

function direct(el, selector) {
  return [...el.children].filter((child) => child.matches(selector));
}

function nodeIdOf(el) {
  const head = direct(el, ".synd-tree-row, .synd-tree-section-head")[0];
  const href = head?.querySelector("a.synd-tree-link")?.getAttribute("href") ?? "";
  const fromHref = PAGE_HREF.exec(href)?.[1];
  return fromHref || el.getAttribute("data-branch-id") || "";
}

function nodeTitle(el) {
  const head = direct(el, ".synd-tree-row, .synd-tree-section-head")[0];
  return (head?.querySelector(".synd-tree-title, .synd-tree-section-label")?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Player outline in document order, with parent ids, from a /p/ syndication page. */
export function playerJournalPlanFromPage(html, pageUrl) {
  const raw = typeof html === "string" ? html : "";
  const document = globalThis.DOMParser ? new DOMParser().parseFromString(raw, "text/html") : null;
  const tree = document?.querySelector?.("ul.synd-tree");
  const nodes = [];
  const walk = (ul, parentId) => {
    if (!ul) return;
    for (const li of direct(ul, "li")) {
      const id = nodeIdOf(li);
      const title = nodeTitle(li);
      const depth = Number(li.getAttribute("data-depth") ?? "0");
      if (id && title) {
        nodes.push({
          id,
          title: title.slice(0, 200),
          depth: Number.isFinite(depth) ? depth : 0,
          parentId,
          index: nodes.length,
        });
      }
      walk(direct(li, "ul.synd-tree-children")[0], id || parentId);
    }
  };
  walk(tree, null);
  let targetId = "";
  try {
    const url = new URL(pageUrl);
    targetId = PAGE_HREF.exec(url.pathname)?.[1] ?? "";
  } catch { /* no target */ }
  const active = document?.querySelector?.("a.synd-tree-link.active");
  if (!targetId && active) targetId = PAGE_HREF.exec(active.getAttribute("href") ?? "")?.[1] ?? "";
  const journalName = nodes.find((node) => node.depth === 0)?.title
    || document?.querySelector?.("title")?.textContent?.split("·")[0]?.trim()
    || "Player syndication";
  return { journalName: journalName.slice(0, 200), nodes, targetId };
}

function ancestorsOf(nodes, targetId) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path = [];
  let current = byId.get(targetId);
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  return path;
}

function pageNodeId(page) {
  return page?.flags?.[SCOPE]?.nodeId ?? "";
}

/**
 * Create the pushed page and any missing parents. Existing pages keep their
 * text unless they are the page being pushed. Sort follows the outline.
 */
export async function upsertPlayerJournal(plan, article, env) {
  const game = env.game ?? globalThis.game;
  if (!game?.user?.isGM) throw new Error("Only a GM can push a player journal");
  const token = env.token;
  if (!token) throw new Error("Player journal push has no syndication token");
  const JournalEntry = env.JournalEntry ?? globalThis.JournalEntry;
  if (!JournalEntry?.create) throw new Error("JournalEntry API unavailable");
  const path = ancestorsOf(plan.nodes, plan.targetId);
  const target = path[path.length - 1];
  if (!target) throw new Error("Syndication page is not in the player outline");
  const matches = rows(game.journal).filter((entry) => {
    const flags = entry?.flags?.[SCOPE] ?? {};
    return flags.kind === "player-journal" && flags.syndicationToken === token;
  });
  if (matches.length > 1) throw new Error("Ambiguous player journals for this syndication");
  let entry = matches[0];
  const flags = { [SCOPE]: { kind: "player-journal", syndicationToken: token } };
  if (!entry) {
    entry = await JournalEntry.create({
      name: plan.journalName,
      ownership: { default: 2 },
      flags,
      pages: [],
    });
  } else if (typeof entry.update === "function" && entry.name !== plan.journalName) {
    await entry.update({ name: plan.journalName });
  }
  if (!entry?.createEmbeddedDocuments || !entry?.updateEmbeddedDocuments) {
    throw new Error("Journal page API unavailable");
  }
  const live = rows(entry.pages);
  const byNode = new Map(live.map((page) => [pageNodeId(page), page]).filter((row) => row[0]));
  const claimed = new Set(byNode.values());
  const level = (depth) => Math.min(3, Math.max(1, depth + 1));
  const creates = [];
  const updates = [];
  for (const node of path) {
    let existing = byNode.get(node.id);
    // Foundry v14 can drop JournalEntryPage flags. Adopt a unique untagged
    // page with the same title so a later push updates it in place.
    if (!existing) {
      const untagged = live.filter((page) => !claimed.has(page) && !pageNodeId(page) && !Object.keys(page?.flags ?? {}).length && page.name === node.title);
      if (untagged.length === 1) existing = untagged[0];
    }
    if (existing) claimed.add(existing);
    const isTarget = node.id === plan.targetId;
    const content = isTarget ? article.html : "";
    if (!existing) {
      creates.push({
        name: node.title,
        type: "text",
        sort: node.index * 1000,
        title: { show: true, level: level(node.depth) },
        text: { content, format: 1 },
        ownership: { default: 2 },
        flags: { [SCOPE]: { kind: "player-journal-page", nodeId: node.id } },
      });
      continue;
    }
    const id = existing.id ?? existing._id;
    updates.push({
      _id: id,
      name: node.title,
      sort: node.index * 1000,
      "title.level": level(node.depth),
      ...(isTarget ? { "text.content": content } : {}),
    });
  }
  for (const page of live) {
    const id = pageNodeId(page);
    const node = plan.nodes.find((row) => row.id === id);
    if (!node || path.some((row) => row.id === id)) continue;
    updates.push({ _id: page.id ?? page._id, sort: node.index * 1000, "title.level": level(node.depth) });
  }
  if (creates.length) await entry.createEmbeddedDocuments("JournalEntryPage", creates);
  if (updates.length) await entry.updateEmbeddedDocuments("JournalEntryPage", updates);
  return entry;
}

export function syndicationTokenFromUrl(pageUrl) {
  try {
    const url = new URL(pageUrl);
    const match = /^\/syndicate\/([A-Za-z0-9_-]+)\/p\/[0-9a-f-]{36}$/i.exec(url.pathname);
    return match?.[1] ?? "";
  } catch {
    return "";
  }
}

export async function applyPlayerJournalPush(payload, env = {}) {
  const pageUrl = typeof payload?.pageUrl === "string" ? payload.pageUrl : "";
  const token = syndicationTokenFromUrl(pageUrl);
  if (!token) throw new Error("Player journal push URL is not a syndication page");
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const response = await fetchImpl(pageUrl, { credentials: "omit" });
  if (!response?.ok) throw new Error("Syndication page unavailable");
  const raw = await response.text();
  const article = (env.articleFromPage ?? articleHtmlFromSyndicationPage)(raw, pageUrl);
  const css = typeof article.css === "string" && article.css.trim() ? `<style>${article.css}</style>` : "";
  const html = sanitizeJournalHtml(`${css}${article.html ?? ""}`);
  const plan = (env.planFromPage ?? playerJournalPlanFromPage)(raw, pageUrl);
  if (!html.trim() && !plan.nodes.length) throw new Error("Syndication page had no article");
  await (env.upsert ?? upsertPlayerJournal)(plan, { ...article, html }, { ...env, token, game: env.game });
  await (env.present ?? presentSyndicationArticle)({ title: article.title || plan.journalName, html, css: article.css ?? "" }, env);
  return { token, pages: ancestorsOf(plan.nodes, plan.targetId).length };
}
