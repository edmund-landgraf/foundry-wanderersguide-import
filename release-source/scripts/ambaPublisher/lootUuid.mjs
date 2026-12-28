/**
 * Fail-soft UUID checks for loot/merchant embeds.
 *
 * Foundry sheet render enriches `@UUID[...]` in actor and item HTML. A missing
 * pack, remastered id, or malformed link can toast "unique identifier could not
 * be found" (foundryvtt#10988, #11926, #5956; pf2e#8286, #8373). Unmatched shop
 * rows already go to actor notes; this keeps matched rows from embedding a
 * dangling link that fails later when the merchant sheet opens.
 */

const CONTENT_LINK = /@(UUID|Compendium)\[([^\]]+)\](?:\{([^}]*)\})?/g;
const BARE_UUID = /^(?:Compendium\.[^\s#]+|(?:Actor|Item|JournalEntry|Macro|RollTable|Scene)\.[A-Za-z0-9]+)(?:#[^\s]*)?$/;

export function normalizeContentUuid(kind, raw) {
  const trimmed = String(raw ?? "").trim().split("#")[0];
  if (!trimmed) return "";
  if (kind === "Compendium" && !trimmed.startsWith("Compendium.")) return `Compendium.${trimmed}`;
  return trimmed;
}

export function collectLootItemUuids(value, found = new Set()) {
  if (typeof value === "string") {
    const re = new RegExp(CONTENT_LINK.source, "g");
    let match;
    while ((match = re.exec(value))) {
      const uuid = normalizeContentUuid(match[1], match[2]);
      if (uuid && !uuid.startsWith(".")) found.add(uuid);
    }
    const bare = value.trim();
    if (BARE_UUID.test(bare) && !bare.startsWith(".")) found.add(bare.split("#")[0]);
    return found;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectLootItemUuids(entry, found);
    return found;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectLootItemUuids(entry, found);
  }
  return found;
}

function stripMissingLinksInString(text, missing) {
  return String(text).replace(new RegExp(CONTENT_LINK.source, "g"), (full, kind, raw, label) => {
    const uuid = normalizeContentUuid(kind, raw);
    if (!missing.has(uuid)) return full;
    return label || uuid;
  });
}

function stripMissingLinks(value, missing) {
  if (typeof value === "string") return stripMissingLinksInString(value, missing);
  if (Array.isArray(value)) return value.map((entry) => stripMissingLinks(entry, missing));
  if (value && typeof value === "object") {
    const next = Array.isArray(value) ? [] : { ...value };
    for (const [key, entry] of Object.entries(value)) next[key] = stripMissingLinks(entry, missing);
    return next;
  }
  return value;
}

async function uuidResolves(uuid, fromUuid) {
  if (!uuid || uuid.startsWith(".")) return true;
  if (typeof fromUuid !== "function") return false;
  try {
    return Boolean(await fromUuid(uuid));
  } catch {
    return false;
  }
}

/**
 * Resolve every document UUID copied onto a loot item.
 * Broken HTML links are rewritten to their label. Remaining bare UUIDs that
 * still miss (rule elements, spell ids) mean the item must not be embedded.
 */
export async function sanitizeLootItemLinks(item, fromUuid) {
  const source = item && typeof item === "object" ? item : {};
  const uuids = [...collectLootItemUuids(source)];
  const missing = new Set();
  for (const uuid of uuids) {
    if (uuid === source?._stats?.compendiumSource) continue;
    if (!(await uuidResolves(uuid, fromUuid))) missing.add(uuid);
  }
  if (!missing.size) return { item: source, missing: [], stripped: false };
  const stripped = stripMissingLinks(source, missing);
  const remaining = [...collectLootItemUuids(stripped)].filter((uuid) => missing.has(uuid));
  return { item: stripped, missing: remaining, stripped: true };
}
