// Turn published Actor, World Item, and verified Compendium Item names in
// journal prose into Foundry @UUID[...] links so GMs can open documents
// directly from room and adventure journals (#440).
// Kept independent of Foundry globals so unit tests and publishers share it.

const FLAG_SCOPE = "amba-bridge";
const COMPENDIUM_ITEM_UUID_RE = /^Compendium\.[^.\s]+\.[^.\s]+\.Item\.[^.\s]+$/;
const OPAQUE_BLOCK_RE = /^<(a|pre|code|script|style|textarea|svg|kbd|h[1-6])\b[^>]*>[\s\S]*?<\/\1\s*>/i;
const READ_ALOUD_CLASS_RE = /\b(?:read-aloud|player-handout|letter-body)\b/i;
const SKIP_CANDIDATE_KINDS = new Set(["letter", "handout", "player-handout", "image"]);

// Common English words and generic VTT nouns that should never auto-link on their own.
const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "her",
  "was", "one", "our", "out", "his", "has", "had", "she", "him", "who",
  "its", "may", "day", "way", "man", "men", "old", "new", "now", "two",
  "use", "any", "get", "set", "run", "see", "own", "room", "door", "wall",
  "floor", "area", "hall", "act", "scene", "note", "page", "map", "journal",
  "treasure", "loot", "item", "actor", "npc", "enemy", "hazard", "trap",
  "quest", "party", "combat", "encounter", "chest", "box", "bag", "key",
  "coin", "gold", "silver", "copper",
]);

const decodeEntities = (value) => String(value ?? "").replace(
  /&(?:amp|lt|gt|quot|apos|#39);/gi,
  (match) => ({
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&#39;": "'",
  }[match.toLowerCase()] ?? match)
);

const escapeHtml = (value) => String(value ?? "").replace(
  /[&<>"']/g,
  (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
);

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function normalizeLookupKey(value) {
  return decodeEntities(String(value ?? ""))
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isValidLinkableName(name) {
  const trimmed = String(name ?? "").trim();
  if (trimmed.length < 3) return false;
  if (/[{}\[\]<>\\\r\n]/.test(trimmed)) return false;
  if (!/[\p{L}]/u.test(trimmed)) return false;
  if (STOPWORDS.has(normalizeLookupKey(trimmed))) return false;
  return true;
}

function isPlayerVisible(doc) {
  const level = doc?.ownership?.default;
  return typeof level === "number" && level >= 2;
}

function nameToPattern(name) {
  const normalized = decodeEntities(String(name ?? ""))
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  let pattern = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "'") pattern += "(?:'|’|‘|&#39;|&apos;)";
    else if (ch === "&") pattern += "(?:&|&amp;)";
    else if (ch === " ") pattern += "\\s+";
    else pattern += escapeRegex(ch);
  }
  return pattern;
}

/**
 * Build a safe, unambiguous lookup index of published Foundry Actors, World Items,
 * and verified Compendium Items referenced by the publish manifest.
 */
export function buildJournalDocumentLinkIndex({
  actors = [],
  items = [],
  actorIds = new Set(),
  itemIds = new Set(),
  moduleId,
  manifest,
} = {}) {
  const byKey = new Map();
  const ambiguous = new Set();

  const register = (rawName, target) => {
    const trimmed = String(rawName ?? "").trim();
    if (!isValidLinkableName(trimmed)) return;
    const key = normalizeLookupKey(trimmed);
    if (!key || ambiguous.has(key)) return;
    const existing = byKey.get(key);
    if (existing) {
      if (existing.uuid === target.uuid) {
        if (target.priority > existing.priority || (target.playerVisible && !existing.playerVisible)) {
          byKey.set(key, {
            ...existing,
            priority: Math.max(existing.priority, target.priority),
            playerVisible: Boolean(existing.playerVisible || target.playerVisible),
          });
        }
        return;
      }
      if (target.priority > existing.priority) {
        byKey.set(key, target);
        return;
      }
      if (target.priority < existing.priority) return;
      byKey.delete(key);
      ambiguous.add(key);
      return;
    }
    byKey.set(key, target);
  };

  for (const actor of actors ?? []) {
    if (!actor?.id || actor.type === "character") continue;
    const flags = actor.flags?.[FLAG_SCOPE] ?? {};
    const samePublish = actorIds.has(actor.id);
    const sameModule = Boolean(moduleId && flags.moduleId === moduleId);
    if (!samePublish && !sameModule) continue;
    const name = String(actor.name ?? "").trim();
    register(name, {
      uuid: `Actor.${actor.id}`,
      documentType: "Actor",
      id: actor.id,
      name,
      priority: samePublish ? 3 : 2,
      playerVisible: isPlayerVisible(actor),
    });
  }

  for (const item of items ?? []) {
    if (!item?.id) continue;
    const flags = item.flags?.[FLAG_SCOPE] ?? {};
    const samePublish = itemIds.has(item.id);
    const sameModule = Boolean(moduleId && flags.moduleId === moduleId);
    if (!samePublish && !sameModule) continue;
    const name = String(item.name ?? "").trim();
    register(name, {
      uuid: `Item.${item.id}`,
      documentType: "Item",
      id: item.id,
      name,
      priority: samePublish ? 3 : 2,
      playerVisible: isPlayerVisible(item),
    });
  }

  for (const candidate of manifest?.candidates ?? []) {
    if (!candidate || candidate.status === "excluded" || candidate.status === "skipped") continue;
    const lootRows = candidate.loot?.items ?? candidate.pf2e?.loot?.items ?? [];
    for (const row of lootRows) {
      if (!row || row.unresolved || typeof row.compendiumUuid !== "string") continue;
      if (!COMPENDIUM_ITEM_UUID_RE.test(row.compendiumUuid)) continue;
      const name = String(row.name ?? "").trim();
      register(name, {
        uuid: row.compendiumUuid,
        documentType: "Item",
        id: row.compendiumUuid,
        name,
        priority: 1,
        playerVisible: false,
      });
    }
    if (
      candidate.foundryDocument === "Item" &&
      typeof candidate.pf2e?.compendiumUuid === "string" &&
      COMPENDIUM_ITEM_UUID_RE.test(candidate.pf2e.compendiumUuid)
    ) {
      const name = String(candidate.title ?? candidate.name ?? "").trim();
      register(name, {
        uuid: candidate.pf2e.compendiumUuid,
        documentType: "Item",
        id: candidate.pf2e.compendiumUuid,
        name,
        priority: 1,
        playerVisible: false,
      });
    }
  }

  return { byKey, ambiguous, size: byKey.size };
}

function tagHasReadAloudClass(tag) {
  const quoted = tag.match(/\bclass\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return READ_ALOUD_CLASS_RE.test(quoted?.[2] ?? quoted?.[3] ?? quoted?.[4] ?? "");
}

function skipNestedElementEnd(source, startIndex, openTag) {
  if (/\/\s*>$/.test(openTag)) return startIndex + openTag.length;
  const nameMatch = /^<([a-z][a-z0-9-]*)/i.exec(openTag);
  if (!nameMatch) return startIndex + openTag.length;
  const tagName = nameMatch[1].toLowerCase();
  const re = new RegExp(`<(\/?)(${tagName})\\b[^>]*>`, "gi");
  re.lastIndex = startIndex + openTag.length;
  let depth = 1;
  let match;
  while ((match = re.exec(source))) {
    const full = match[0];
    if (match[1] === "/") {
      depth -= 1;
      if (depth === 0) return re.lastIndex;
    } else if (!/\/\s*>$/.test(full)) {
      depth += 1;
    }
  }
  return source.length;
}

function protectedTokenEnd(source, index, skipReadAloud) {
  const tail = source.slice(index);
  if (tail[0] === "<") {
    const comment = tail.match(/^<!--[\s\S]*?-->/);
    if (comment) return index + comment[0].length;
    const block = tail.match(OPAQUE_BLOCK_RE);
    if (block) return index + block[0].length;
    const tag = tail.match(/^<[^>]+>/);
    if (tag) {
      if (skipReadAloud && !/^<\//.test(tag[0]) && tagHasReadAloudClass(tag[0])) {
        return skipNestedElementEnd(source, index, tag[0]);
      }
      return index + tag[0].length;
    }
    return index;
  }
  if (tail[0] === "[") {
    if (tail.startsWith("[[")) {
      let j = index + 2;
      let depth = 2;
      for (; j < source.length && depth > 0; j++) {
        if (source[j] === "[") depth += 1;
        else if (source[j] === "]") depth -= 1;
      }
      if (depth > 0) return source.length;
      if (source[j] === "{") {
        const end = source.indexOf("}", j);
        if (end >= 0) j = end + 1;
      }
      return j;
    }
    const md = tail.match(/^\[([^\]\n]+)\]\(([^)\s]+)\)/);
    if (md) return index + md[0].length;
    return index;
  }
  if (tail[0] === "@") {
    const start = tail.match(/^@[A-Za-z][\w-]*\[/);
    if (!start) return index;
    let j = index + start[0].length;
    let depth = 1;
    for (; j < source.length && depth > 0; j++) {
      if (source[j] === "[") depth += 1;
      else if (source[j] === "]") depth -= 1;
    }
    if (depth > 0) return source.length;
    if (source[j] === "{") {
      const end = source.indexOf("}", j);
      if (end >= 0) j = end + 1;
    }
    return j;
  }
  return index;
}

/**
 * Safely and idempotently replace actor and item names in journal HTML with
 * Foundry @UUID[...] links, skipping HTML tags/attributes, existing links,
 * code/pre/script/style/heading blocks, existing enrichers, and (when enabled)
 * read-aloud or player-facing boundaries.
 */
export function linkJournalDocumentNames(html, index, { playerFacing = false, skipReadAloud = false } = {}) {
  const source = String(html ?? "");
  if (!source || !index?.byKey?.size) return { html: source, linked: 0 };

  const eligible = [];
  const eligibleByKey = new Map();
  for (const [key, target] of index.byKey.entries()) {
    if (playerFacing && !target.playerVisible) continue;
    eligible.push(target);
    eligibleByKey.set(key, target);
  }
  if (!eligible.length) return { html: source, linked: 0 };

  eligible.sort((a, b) => b.name.length - a.name.length);
  const patterns = [...new Set(eligible.map((entry) => nameToPattern(entry.name)).filter(Boolean))];
  if (!patterns.length) return { html: source, linked: 0 };

  const re = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${patterns.join("|")})(?![\\p{L}\\p{N}_-])`, "giu");
  let linked = 0;

  const linkPlainText = (segment) => {
    if (!segment) return segment;
    return segment.replace(re, (match) => {
      const decoded = decodeEntities(match);
      if (/[{}\[\]\r\n]/.test(decoded)) return match;
      const target = eligibleByKey.get(normalizeLookupKey(decoded));
      if (!target) return match;
      linked += 1;
      return `@UUID[${target.uuid}]{${escapeHtml(decoded)}}`;
    });
  };

  let out = "";
  let pos = 0;
  let plain = 0;
  while (pos < source.length) {
    const ch = source[pos];
    if (ch !== "<" && ch !== "@" && ch !== "[") {
      pos += 1;
      continue;
    }
    const end = protectedTokenEnd(source, pos, skipReadAloud);
    if (end === pos) {
      pos += 1;
      continue;
    }
    out += linkPlainText(source.slice(plain, pos));
    out += source.slice(pos, end);
    pos = end;
    plain = end;
  }
  out += linkPlainText(source.slice(plain));
  return { html: out, linked };
}

/**
 * Enrich a prepared Foundry journal text page with dynamic Actor/Item @UUID links.
 * Respects GM-only / player-facing boundaries and drops stale Markdown when HTML changes.
 */
export function enrichJournalPageDocumentLinks(page, index, { sourcePage, candidate } = {}) {
  if (!page || page.type !== "text" || typeof page.text?.content !== "string" || !index?.byKey?.size) {
    return page;
  }
  const kind = String(candidate?.kind ?? "").toLowerCase();
  if (SKIP_CANDIDATE_KINDS.has(kind)) return page;

  const isGmPage = Boolean(
    sourcePage?.gmOnly ||
    candidate?.adventureBook ||
    candidate?.provenance?.kind === "adventure-book-index" ||
    candidate?.provenance?.kind === "adventure-book-act"
  );
  const defaultOwnership = typeof sourcePage?.ownership?.default === "number"
    ? sourcePage.ownership.default
    : typeof page.ownership?.default === "number"
      ? page.ownership.default
      : typeof candidate?.ownership?.default === "number"
        ? candidate.ownership.default
        : 0;
  const playerFacing = !isGmPage && defaultOwnership > 0;
  const skipReadAloud = !isGmPage;

  const result = linkJournalDocumentNames(page.text.content, index, { playerFacing, skipReadAloud });
  if (result.html === page.text.content) return page;
  const { markdown, ...text } = page.text;
  return { ...page, text: { ...text, format: 1, content: result.html } };
}
