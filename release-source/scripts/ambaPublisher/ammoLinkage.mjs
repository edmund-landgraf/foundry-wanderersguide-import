/**
 * PF2e ammunition base linkage for shop/loot embed (PF2e 7.7+ / 8.x, Foundry v14).
 *
 * Special/modular ammo items (Bane Ammunition, Life Shot, Feather Token ammunition, …)
 * are `type: "ammo"` with:
 *   system.craftableAs  — AmmoType[]: empty = any non-magazine kind; null = not special
 *   system.baseItem     — AmmoType | null: selected kind (`arrows`, `bolts`, …)
 *   system.uses         — { value, max, autoDestroy }; unused for linkage
 *
 * Creating an owned special item with `craftableAs` set and empty `baseItem` opens
 * `PF2E.Item.Ammo.SpecialAmmoPicker` (the publish-stall modal). Setting
 * `system.baseItem` on the create payload skips that prompt.
 *
 * `AmmoPF2e.prepareBaseData` derives `system.stackGroup` from `baseItem`. We do not
 * write `stackGroup`, `system.traits`, rules, or flags, and we never overwrite a
 * non-empty `system.baseItem`.
 *
 * Unmigrated `consumable` rows with `system.category === "ammo"` may still use
 * `system.stackGroup`; that field is filled only when empty.
 */

export const DEFAULT_AMMO_BASE = "arrows";

const BASE_AMMO_BY_NAME = new Map([
  ["arrows", "arrows"],
  ["arrow", "arrows"],
  ["bolts", "bolts"],
  ["bolt", "bolts"],
  ["blowgun darts", "blowgun-darts"],
  ["blowgun dart", "blowgun-darts"],
  ["sling bullets", "sling-bullets"],
  ["sling bullet", "sling-bullets"],
  ["sling stones", "sling-bullets"],
  ["sling stone", "sling-bullets"],
  ["rounds", "rounds"],
  ["spray pellets", "spray-pellets"],
  ["wooden taws", "wooden-taws"],
  ["projectile ammo", "projectile-ammo"],
]);

function plainSystem(item) {
  const system = item?.system;
  return system && typeof system === "object" ? system : null;
}

function nameKey(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function linkedBase(system) {
  const value = typeof system?.baseItem === "string" ? system.baseItem.trim() : "";
  return value || null;
}

export function baseAmmoTypeFromName(name) {
  const key = nameKey(name);
  if (BASE_AMMO_BY_NAME.has(key)) return BASE_AMMO_BY_NAME.get(key);
  const bundle = /^(arrows|bolts)\s+\d+$/.exec(key);
  if (bundle) return BASE_AMMO_BY_NAME.get(bundle[1]);
  return null;
}

export function isAmmoItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "ammo") return true;
  return item.type === "consumable" && plainSystem(item)?.category === "ammo";
}

export function isSpecialAmmo(item) {
  if (!isAmmoItem(item) || hasLinkedAmmoBase(item)) return false;
  const system = plainSystem(item);
  if (item.type === "ammo") return Array.isArray(system?.craftableAs);
  return system?.category === "ammo";
}

export function hasLinkedAmmoBase(item) {
  const system = plainSystem(item);
  if (!system) return false;
  if (linkedBase(system)) return true;
  if (item.type === "consumable" && typeof system.stackGroup === "string" && system.stackGroup.trim()) return true;
  return false;
}

function allowedBases(item) {
  const craftableAs = plainSystem(item)?.craftableAs;
  if (!Array.isArray(craftableAs) || craftableAs.length === 0) return null;
  return new Set(craftableAs.filter((value) => typeof value === "string" && value.trim()));
}

function impliedBaseFromName(item) {
  const name = nameKey(item?.name);
  if (/\bbolts?\b/.test(name)) return "bolts";
  if (/\barrows?\b/.test(name)) return "arrows";
  if (/\bblowgun\b/.test(name)) return "blowgun-darts";
  if (/\bsling\b/.test(name)) return "sling-bullets";
  return null;
}

export function companionAmmoBases(items) {
  const bases = [];
  for (const item of items ?? []) {
    if (!isAmmoItem(item) || isSpecialAmmo(item)) continue;
    const fromField = linkedBase(plainSystem(item));
    const fromName = baseAmmoTypeFromName(item.name);
    const base = fromField ?? fromName;
    if (base && !bases.includes(base)) bases.push(base);
  }
  return bases;
}

export function chooseAmmoBase(item, companionBases) {
  if (hasLinkedAmmoBase(item)) return linkedBase(plainSystem(item));
  const allowed = allowedBases(item);
  const companions = (companionBases ?? []).filter((base) => !allowed || allowed.has(base));
  if (companions.includes("arrows")) return "arrows";
  if (companions.includes("bolts")) return "bolts";
  if (companions[0]) return companions[0];
  const implied = impliedBaseFromName(item);
  if (implied && (!allowed || allowed.has(implied))) return implied;
  if (allowed) return [...allowed][0] ?? DEFAULT_AMMO_BASE;
  return DEFAULT_AMMO_BASE;
}

export function applyAmmoBaseLinkage(item, baseType) {
  if (!item || typeof item !== "object" || !baseType || hasLinkedAmmoBase(item)) return item;
  item.system = { ...(item.system ?? {}), baseItem: baseType };
  return item;
}

/** Mutate embedded Item create payloads so special ammo is linked before PF2e `_preCreate`. */
export function linkSpecialAmmunition(items) {
  const rows = Array.isArray(items) ? items : [];
  const companions = companionAmmoBases(rows);
  for (const item of rows) {
    if (!isSpecialAmmo(item) || hasLinkedAmmoBase(item)) continue;
    applyAmmoBaseLinkage(item, chooseAmmoBase(item, companions));
  }
  return rows;
}
