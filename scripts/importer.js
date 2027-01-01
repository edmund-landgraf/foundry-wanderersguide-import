import { KIND_TYPES, PACK_TYPES } from "./item-types.js";
// Foundry-side import. Uses Foundry/PF2e globals (game, Actor, Item, Folder, ChatMessage).
import { MODULE_ID, HOMEBREW_FOLDER } from "./constants.js";
import { DOMAIN_PROMPT, DEITY_PROMPT } from "./prompt-data.js";
import { customItemData, customItemsHtml } from "./custom-items.js";
import { mergeFormulas, assignContainers, formulasHtml } from "./formulas.js";
import { auditImportCoverage, leftoverValues, CLASS_SUPPORT_NOTE } from "./coverage.js";
import { unwrapCatalog, CATALOG_NOT_LOADED, loadMatchCatalog } from "./match-catalog.js";
import { formatFoundryGolden, relevantIndexRows, stringifyFoundryGolden, validateFoundryGolden } from "./golden-capture.js";
import { findDowntimeActivities } from "./api.js";
import { appendDefaultExplorationActivities } from "./default-activities.js";
import { buildPlan, downtimePlanEntries, matchEntries, missReport, sluggify, resolveImageUrl, imageUrlFoundryAccepts, FALLBACK_IMG, wgChoiceHints, matchChoice, choiceNameKeys, defaultFlag, spellcastingPlan, spellSlotWarnings, preparedSlotUpdates, entryKeyFor, diffPlan, parityCheck, normalizeMatchCatalog, selectedKeyAttributeAnswers, familiarNeedsAbilityBrowser, familiarAbilityMinimum, familiarAbilityCount, familiarAbilitiesSatisfied, uniqueFamiliarAbility } from "./mapping.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let indexCache = null;
// Uses each pack's already-loaded default index (name, type). We deliberately do NOT call
// pack.getIndex({ fields }) here: on Foundry v14 + PF2e, requesting extra fields across all Item
// packs (feats-srd 6k+, equipment 5.9k) re-extracts every document and froze the client for
// minutes (the "stalled import"). Slug is derived from the name (PF2e slugs are sluggified names).
async function compendiumIndex() {
  if (indexCache) return indexCache;
  const rows = [];
  for (const pack of game.packs.filter((p) => p.documentName === "Item")) {
    const idx = pack.indexed ? pack.index : await pack.getIndex();
    for (const e of idx) {
      if (!PACK_TYPES.has(e.type)) continue;
      rows.push({ type: e.type, slug: e.system?.slug ?? sluggify(e.name), name: e.name, level: e.system?.level?.value ?? null, uuid: e.uuid ?? `Compendium.${pack.collection}.Item.${e._id}` });
    }
  }
  return (indexCache = rows);
}

function homebrewItemData(entry, folderId) {
  const type = entry.packType === "equipment" ? "equipment" : entry.packType;
  return {
    name: entry.name,
    type,
    folder: folderId,
    system: { description: { value: "<p>Imported from Wanderer's Guide (no compendium match).</p>" } },
    flags: { [MODULE_ID]: { wgContentId: entry.wgContentId ?? null, homebrew: true } },
  };
}

// Runtime state that must survive an idempotent re-import. Keep this separate from the
// PF2e document mutation code so the preservation rules can be tested without Foundry.
/** Item kinds are created in this order. Deity comes after class so Deity (Cleric)'s
 *  {not:"deity"} ChoiceSet can run and record the selection before a standalone deity
 *  item exists (#143). Equipment still precedes class so ikon ChoiceSets can see gear. */
export const APPLY_KIND_ORDER = Object.freeze(["ancestry", "heritage", "background", "lore", "equipment", "class", "deity", "feat", "downtime-activity", "spell"]);

/** Keep a GM-added downtime action. Managed copies stay in `managedIds` and are replaced on re-import. */
export function existingDowntimeKeep(items, entry, managedIds = new Set()) {
  const slug = entry?.slug;
  if (!slug) return null;
  return [...(items ?? [])].find((item) => {
    if (managedIds.has(item.id)) return false;
    if (item.type !== "action") return false;
    return (item.system?.slug || sluggify(item.name)) === slug;
  }) ?? null;
}

export function captureRuntimeState(actor) {
  if (!actor) return null;
  const items = [...(actor.items ?? [])];
  const getFlag = (item, key) => item.getFlag?.(MODULE_ID, key) ?? item.flags?.[MODULE_ID]?.[key];
  const slots = {};
  for (const item of items) {
    if (getFlag(item, "kind") !== "spellcasting") continue;
    const source = getFlag(item, "wgSource") ?? item.name;
    slots[source] = Object.fromEntries(Object.entries(item.system?.slots ?? {}).map(([rank, value]) => [rank, {
      ...(value ?? {}),
      prepared: Array.isArray(value?.prepared) ? value.prepared.map((p) => {
        if (!p || typeof p !== "object") return p;
        const doc = items.find((i) => i.id === p.id);
        return { ...p, expended: !!p.expended, slug: doc?.system?.slug ?? p.slug ?? null, name: doc?.name ?? p.name ?? null };
      }) : value?.prepared,
    }]));
  }
  return {
    currentHp: actor.system?.attributes?.hp?.value ?? null,
    maxHp: actor.system?.attributes?.hp?.max ?? null,
    tempHp: actor.system?.attributes?.hp?.temp ?? null,
    ...(actor.system?.resources?.focus ? { focus: { ...actor.system.resources.focus } } : {}),
    spellcasting: slots,
  };
}

export function preservedCurrentHp(state, newMaxHp, existing) {
  if (!existing) return newMaxHp;
  if (state?.currentHp == null || newMaxHp == null) return null;
  return Math.max(0, Math.min(Number(state.currentHp), Number(newMaxHp)));
}

/** Build the PF2e focus-resource update independently of HP availability. */
export function focusResourcePatch(plan, runtime, existing) {
  if (plan?.focusMax == null) return null;
  const max = Number(plan.focusMax);
  const value = existing && runtime?.focus?.value != null
    ? Math.max(0, Math.min(Number(runtime.focus.value), max))
    : max;
  return {
    "system.resources.focus.max": max,
    "system.resources.focus.value": value,
  };
}

/** Keep spent slot counts when WG capacity changes. Prepared membership comes from the new entry, not the old list. */
export function mergedSpellSlots(fresh, saved) {
  const out = {};
  for (const [rank, value] of Object.entries(fresh ?? {})) {
    const old = saved?.[rank] ?? {};
    const max = Number(value?.max ?? 0);
    const oldMax = Number(old.max ?? max);
    const oldValue = Number(old.value ?? oldMax);
    const spent = Math.max(0, oldMax - oldValue);
    out[rank] = { ...(value ?? {}), max, value: Math.max(0, Math.min(max, max - spent)) };
  }
  return out;
}

async function restoreSpellcastingState(actor, state) {
  if (!state || !Object.keys(state).length) return;
  for (const item of [...(actor.items ?? [])]) {
    const source = item.getFlag?.(MODULE_ID, "wgSource") ?? item.flags?.[MODULE_ID]?.wgSource ?? item.name;
    const saved = state[source];
    if (!saved || item.type !== "spellcastingEntry") continue;
    await item.update({ "system.slots": mergedSpellSlots(item.system?.slots, saved) });
  }
}

// ---- ChoiceSets answered from WG (PLAN 7.2) ------------------------------------------------
// WG records each select operation's answer (character.operation_data.selections). For a ChoiceSet
// on an item we create, or on an item granted by its GrantItem rules, we use (in this order):
//   1. WG's explicit answer for that feature, accepted only if it names exactly one legal option;
//   2. on re-import, the selection already stored on the actor for the same compendium item, if still legal.
// Nothing is guessed from other names and the first option is never taken. Anything left open is
// recorded as unresolved and PF2e's own prompt is shown to the user (AMBA_REUSE_PLAN section 3).
// WG heading -> PF2e item that answers the same choice (same list as coverFeatureGaps).
const FEATURE_OWNER_ALIASES = Object.freeze([["domains", "domain-initiate"]]);

export function choiceContext(exp, plan, index, actor, { semanticSuffixes = null, catalog = null } = {}) {
  const hints = wgChoiceHints(exp);
  // Runtime grants have PF2e names and may lack the source WG content ID.
  // Route them through reviewed catalog aliases, never unrelated global hints.
  const ownerAliases = new Map();
  const addOwnerAlias = (source, target) => {
    if (!hints.has(source)) return;
    const owners = ownerAliases.get(target) ?? new Set();
    owners.add(source);
    ownerAliases.set(target, owners);
  };
  for (const [source, aliases] of normalizeMatchCatalog(catalog).aliases) {
    const owner = source.slice(source.indexOf(":") + 1);
    for (const alias of aliases) addOwnerAlias(owner, alias.target);
  }
  for (const [source, target] of FEATURE_OWNER_ALIASES) addOwnerAlias(source, target);
  const ownerKey = (owner) => {
    const slug = sluggify(owner);
    if (hints.has(slug)) return slug;
    const aliases = ownerAliases.get(slug);
    if (aliases?.size === 1) return [...aliases][0];
    // "Deity (Cleric)" is the PF2e item; WG stores the same answers under "Deity".
    const bare = sluggify(String(owner ?? "").replace(/ \([^()]+\)$/, ""));
    if (bare && bare !== slug && hints.has(bare)) return bare;
    return slug;
  };
  const fixedNames = new Set(
    exp?.content?.raw_data_dump?.variables?.PHYSICAL_FEATURE_NAMES?.value
      ?.map((name) => sluggify(name))
      .filter(Boolean) ?? []
  );
  // Ancestry feats such as Clan Pistol are not in PHYSICAL_FEATURE_NAMES but uniquely name a Clan Weapon option (#22).
  const featNames = [];
  for (const [bucket, list] of Object.entries(exp?.content?.feats_features ?? {})) {
    if (bucket === "physicalFeatures") continue;
    for (const f of list ?? []) if (f?.name) featNames.push(f.name);
  }
  const uuidName = new Map(index.map((r) => [r.uuid, r.name]));
  const previous = new Map();
  for (const i of actor?.items ?? []) {
    const src = i._stats?.compendiumSource ?? i.flags?.core?.sourceId;
    // PF2e keeps a made choice in flags.pf2e.rulesSelections and/or on the ChoiceSet rule itself.
    const sel = { ...(i._source?.flags?.pf2e?.rulesSelections ?? {}) };
    for (const r of i._source?.system?.rules ?? []) if (r?.key === "ChoiceSet" && r.selection != null) sel[r.flag ?? defaultFlag(i.name)] ??= r.selection;
    if (src && Object.keys(sel).length) previous.set(src, { ...(previous.get(src) ?? {}), ...sel });
  }
  const used = new Set();
  const markUsed = (owner) => { for (const k of hints.keys?.get(sluggify(owner)) ?? []) used.add(k); };
  const markHintUsed = (hint) => {
    const wanted = sluggify(hint);
    for (const [owner, values] of hints) {
      if (!values.some((value) => sluggify(value) === wanted)) continue;
      for (const key of hints.keys?.get(owner) ?? []) used.add(key);
    }
  };
  const assigned = new Map();
  const resolvedChoices = new Map();
  const hintKey = (owner, ownerWgId) => ownerWgId != null && hints.byId?.has(String(ownerWgId))
    ? `id:${ownerWgId}`
    : `name:${ownerKey(owner)}`;
  const specific = (owner, ownerWgId = null) => ownerWgId != null && hints.byId?.has(String(ownerWgId))
    ? hints.byId.get(String(ownerWgId))
    : hints.get(ownerKey(owner)) ?? [];
  const available = (owner, ownerWgId = null) => specific(owner, ownerWgId).filter((hint) => !assigned.get(hintKey(owner, ownerWgId))?.has(sluggify(hint)));
  const consume = (owner, hint, ownerWgId = null) => {
    const key = hintKey(owner, ownerWgId);
    const set = assigned.get(key) ?? new Set();
    set.add(sluggify(hint));
    assigned.set(key, set);
    for (const source of hints.sources ?? []) {
      const owns = ownerWgId != null && hints.byId.has(String(ownerWgId)) ? source.ownerId === String(ownerWgId) : source.owner === ownerKey(owner);
      if (owns && sluggify(source.name) === sluggify(hint)) used.add(source.key);
    }
  };
  const pick = (owner, labels, ownerWgId = null) => {
    const alreadyUsed = assigned.get(hintKey(owner, ownerWgId)) ?? new Set();
    const available = specific(owner, ownerWgId).filter((hint) => !alreadyUsed.has(sluggify(hint)));
    // Exact labels are considered before prefix matches, so "Halfling Luck" cannot select Halfling
    // while "Human" is also an answer. The first still-unused exact answer is the one consumed.
    const exact = available
      .map((hint) => ({ hint, index: labels.findIndex((label) => sluggify(label) === sluggify(hint)) }))
      .find((x) => x.index >= 0);
    // Runtime options have already been filtered by PF2e. A parenthesized
    // variant is safe only when exactly one offered option has the base name.
    const variant = available.map((hint) => {
      const hits = labels.map((label, index) => sluggify(label.replace(/ \([^()]+\)$/, "")) === sluggify(hint) ? index : -1).filter((index) => index >= 0);
      return { hint, index: hits.length === 1 ? hits[0] : -1 };
    }).find((x) => x.index >= 0);
    const candidate = exact ?? variant ?? available.map((hint) => ({ hint, index: uniqueChoice(labels, [hint]) })).find((x) => x.index >= 0);
    if (!candidate?.hint) return null;
    consume(owner, candidate.hint, ownerWgId);
    return candidate.index;
  };
  const beliefs = String(exp?.character?.details?.info?.beliefs ?? "").trim();
  return { hints, fixedNames, featNames, index, uuidName, previous, used, markUsed, markHintUsed, conflicts: new Map(), unresolved: [], specific, available, consume, pick, assigned, beliefs, semanticSuffixes, resolvedChoices, keyAbilityUsed: new Set(), actor };
}

/** Index of the single option matching the hints, or -1 when none or more than one match. */
export function uniqueChoice(labels, hintNames) {
  const hits = new Set();
  for (const h of hintNames) { const i = matchChoice(labels, [h]); if (i >= 0) hits.add(i); }
  if (hits.size !== 1) return -1;
  const [i] = hits;
  // Also reject when a second label matches the same hint (e.g. two "Fire" options).
  const others = labels.filter((l, k) => k !== i && matchChoice([l], hintNames) === 0);
  return others.length ? -1 : i;
}

/** Index of the one label that a WG feat uniquely names, including a trailing parenthetical (Clan Pistol → Clan Pistol (Ancestry Feat)). */
export function uniqueFeatOption(labels, featNames) {
  const slugs = new Set((featNames ?? []).map((n) => sluggify(n)).filter(Boolean));
  const hits = (labels ?? []).map((label, i) => {
    const slug = sluggify(label);
    const bare = sluggify(String(label).replace(/ \([^()]+\)$/, ""));
    return slugs.has(slug) || (bare && bare !== slug && slugs.has(bare)) ? i : -1;
  }).filter((i) => i >= 0);
  return hits.length === 1 ? hits[0] : null;
}

/** Return the sole PF2e label that exactly matches a WG-computed fixed grant. */
export function uniqueFixedChoice(labels, fixedNames) {
  const known = new Set([...fixedNames ?? []].map(sluggify).filter(Boolean));
  const hits = labels.filter((label) => known.has(sluggify(label)));
  return hits.length === 1 ? hits[0] : null;
}

async function filterAccepts(c, uuid) {
  const tags = c.filter.filter((f) => typeof f === "string" && f.startsWith("item:tag:")).map((f) => f.slice(9));
  const traits = c.filter.filter((f) => typeof f === "string" && f.startsWith("item:trait:")).map((f) => f.slice(11));
  if (!tags.length && !traits.length) return false;
  const doc = await fromUuid(uuid).catch(() => null);
  if (!doc || (c.itemType ?? "feat") !== doc.type) return false;
  const t = doc.system?.traits ?? {};
  return tags.every((x) => (t.otherTags ?? []).includes(x)) && traits.every((x) => (t.value ?? []).includes(x));
}

/** PF2e ChoiceSet `choices: { config: "skills" }` -> [{ value, label }] from CONFIG.PF2E (8.6.1). */
export function configChoices(choices, config = globalThis.CONFIG?.PF2E) {
  // PF2e 8.6.1 accepts both "weaponGroups" and { config: "skills" } for CONFIG-backed choices.
  const key = typeof choices === "string" ? choices : choices && typeof choices === "object" && !Array.isArray(choices) ? choices.config : null;
  const table = typeof key === "string" ? config?.[key] : null;
  if (!table || typeof table !== "object") return choices;
  return Object.entries(table).map(([value, x]) => ({ value, label: typeof x === "string" ? x : x?.label ?? value }));
}

/** Localized ChoiceSet label; an unlocalized PF2E.* key falls back to its value slug or last key segment (PF2E.Dragon.Adamantine -> Adamantine). */
export function choiceLabel(label, value) {
  const text = globalThis.game?.i18n?.localize?.(label) ?? label;
  if (!/^PF2E\./.test(String(text))) return text;
  if (typeof value === "string" && !value.includes(".")) return value;
  return String(text).split(".").pop();
}

export async function resolveChoiceSet(rule, ownerName, ctx, { sourceUuid = null, flag = null, ownerWgId = null } = {}) {
  const specific = ctx.specific(ownerName, ownerWgId);
  const prev = sourceUuid && flag ? ctx.previous.get(sourceUuid)?.[flag] : undefined;
  const c = configChoices(rule.choices);
  if (Array.isArray(c)) {
    const opts = c.map((o) => {
      const value = typeof o === "object" ? o.value : o;
      const label = (typeof o === "object" && o.label ? choiceLabel(o.label, value) : null) ?? (typeof value === "string" ? ctx.uuidName.get(value) : null) ?? String(value);
      return { value, label: typeof value === "string" && ctx.uuidName.has(value) ? ctx.uuidName.get(value) : label };
    });
    if (specific.length) {
      let i = ctx.pick(ownerName, opts.map((o) => o.label), ownerWgId);
      if (i == null) i = ctx.pick(ownerName, opts.map((o) => String(o.value)), ownerWgId);
      if (i != null) return { value: opts[i].value, label: opts[i].label, via: "WG selection" };
    }
    // Some WG grants are fixed physical features rather than select answers.
    // If PF2e asks the equivalent ChoiceSet, accept only one option whose label
    // exactly matches a physical feature WG already computed. Never use this
    // fallback for arbitrary first options or ambiguous labels.
    const fixedLabel = uniqueFixedChoice(opts.map((option) => option.label), ctx.fixedNames);
    const fixed = fixedLabel ? opts.find((option) => option.label === fixedLabel) : null;
    if (!specific.length && fixed) return { value: fixed.value, label: fixed.label, via: "WG fixed grant" };
    if (!specific.length && prev !== undefined) {
      const o = opts.find((x) => JSON.stringify(x.value) === JSON.stringify(prev));
      if (o) return { value: o.value, label: o.label, via: "existing Foundry selection (still legal)" };
    }
    return null;
  }
  if (c && typeof c === "object" && Array.isArray(c.filter)) {
    const type = c.itemType ?? "feat";
    for (const h of ctx.available(ownerName, ownerWgId)) {
      const keys = choiceNameKeys(h, ctx.semanticSuffixes ?? undefined);
      const rows = ctx.index.filter((r) => r.type === type && (keys.includes(sluggify(r.name)) || keys.includes(sluggify(r.name.replace(/ \([^()]+\)$/, "")))));
      const legal = [];
      for (const r of rows) if (await filterAccepts(c, r.uuid)) legal.push(r);
      if (legal.length === 1) {
        ctx.consume(ownerName, h, ownerWgId);
        const chosen = ctx.resolvedChoices.get(sluggify(h)) ?? new Set();
        chosen.add(legal[0].uuid);
        ctx.resolvedChoices.set(sluggify(h), chosen);
        return { value: legal[0].uuid, label: legal[0].name, via: "WG selection" };
      }
    }
    if (!specific.length && typeof prev === "string" && await filterAccepts(c, prev)) return { value: prev, label: ctx.uuidName.get(prev) ?? prev, via: "existing Foundry selection (still legal)" };
  }
  return null;
}

/** Apply PF2e's character-sheet location for a WG feat-slot entry. */
/** Apply WG's resolved class key ability to PF2e's class-item selection field. */
export function applyKeyAbilityData(entry, data) {
  if (entry.kind !== "class" || !entry.keyAbility || !data?.system?.keyAbility) return data;
  // Only a key attribute the PF2e class offers; anything else stays unselected (reported, never forced).
  const legal = data.system.keyAbility.value;
  if (Array.isArray(legal) && legal.length && !legal.includes(entry.keyAbility)) return data;
  data.system.keyAbility = { ...data.system.keyAbility, selected: entry.keyAbility };
  return data;
}

/**
 * Attributes PF2e will accept as the class key: the prepared actor list, the class
 * item's own value list, and keyOptions on embedded subfeatures. Psychic leaves
 * class.keyAbility.value empty and gets "cha" from Emotional Acceptance; Class
 * prepareActorData can also reset keyOptions to that empty list after subfeatures
 * have already contributed (#53, same subfeature path as Rogue rackets in #82).
 */
export function legalKeyOptions(actor) {
  const opts = [];
  const add = (list) => { if (Array.isArray(list)) for (const value of list) if (value) opts.push(value); };
  add(actor?.system?.build?.attributes?.keyOptions);
  for (const item of actor?.items ?? []) {
    if (item.type === "class") add(item.system?.keyAbility?.value);
    add(item.system?.subfeatures?.keyOptions);
  }
  return [...new Set(opts)];
}

/** Select only after PF2e has prepared the current class and its racket / mind subfeatures. */
export async function reconcileClassKeyAbility(actor, keyAbility) {
  if (!["str", "dex", "con", "int", "wis", "cha"].includes(keyAbility)) return false;
  const cls = actor.items.find((item) => item.type === "class" && item.flags?.[MODULE_ID]?.kind === "class");
  if (!cls || !legalKeyOptions(actor).includes(keyAbility)) return false;
  if (cls.system.keyAbility.selected !== keyAbility) {
    await actor.updateEmbeddedDocuments("Item", [{ _id: cls.id, "system.keyAbility.selected": keyAbility }], { render: false });
  }
  return true;
}

export function applyFeatSlotData(entry, data) {
  if (entry.kind !== "feat" || !data?.system || data.type !== "feat") return data;
  const category = data.system.category;
  const group = ["ancestry", "class"].includes(category) && entry.featGroup
    ? entry.featGroup
    : category === "skill" ? "skill" : category === "general" ? "general" : null;
  // Class/ancestry features and actions are exported alongside selected feats,
  // but must remain in their feature/action groups rather than occupying slots.
  if (!group || !["ancestry", "class", "skill", "general"].includes(group) || !Number.isFinite(Number(entry.level))) return data;
  data.system.location = `${group}-${Number(entry.level)}`;
  data.system.level = { ...(data.system.level ?? {}), taken: Number(entry.level) };
  return data;
}

export async function prefillChoices(data, ctx, notes, sourceName = null, sourceWgId = null) {
  const rules = data.system?.rules;
  if (!Array.isArray(rules)) return;
  const src = data._stats?.compendiumSource ?? data.flags?.core?.sourceId ?? null;
  // A WG feature can have a descriptive display name while the PF2e
  // compendium uses a canonical name (for example "Redemption Cause" ->
  // "Redemption"). Try the WG entry name first so its explicit answer is
  // still consumed after canonical matching, then fall back to the document
  // name for normal imports and prior Foundry selections.
  const owners = [...new Set([sourceName, data.name].filter(Boolean))];
  for (const rule of rules) {
    if (rule?.key === "ChoiceSet" && rule.selection == null) {
      // Actor-dependent options are built at prepare time. An early answer can grant a child the predicate would reject.
      // Deity document ChoiceSets are an exception: WG's beliefs name the deity, and a standalone
      // deity item imported first can make PF2e's {not:"deity"} predicate skip the prompt entirely.
      if (ruleDependsOnActor(rule) && !isDeityItemChoiceSet(rule)) continue;
      const flag = rule.flag ?? defaultFlag(data.name);
      let hit = null;
      if (isDeityItemChoiceSet(rule)) {
        const row = deityIndexChoice(ctx.index, ctx.beliefs);
        if (row) hit = { value: row.uuid, label: row.name, via: "WG deity" };
      }
      if (!hit && !isDeityItemChoiceSet(rule)) {
        for (const [candidateIndex, candidate] of owners.entries()) {
          hit = await resolveChoiceSet(rule, candidate, ctx, { sourceUuid: src, flag, ownerWgId: candidateIndex === 0 ? sourceWgId : null });
          if (hit) break;
          if (ctx.specific(candidate, candidateIndex === 0 ? sourceWgId : null).length) break;
        }
      }
      if (!hit) { ctx.unresolved.push({ owner: data.name, flag, reason: "no explicit WG answer matching exactly one legal option; PF2e will ask" }); continue; }
      rule.selection = hit.value;

      foundry.utils.setProperty(data, `flags.pf2e.rulesSelections.${flag}`, hit.value);
      notes.push(`choice ${data.name}: ${hit.label} (pre-filled from ${hit.via})`);
    } else if (rule?.key === "GrantItem" && typeof rule.uuid === "string" && rule.uuid.startsWith("Compendium.") && !ruleDependsOnActor(rule)) {
      const granted = await fromUuid(rule.uuid).catch(() => null);
      for (const gr of granted?.system?.rules ?? []) {
        if (gr?.key !== "ChoiceSet" || gr.selection != null || ruleDependsOnActor(gr)) continue;
        const flag = gr.flag ?? defaultFlag(granted.name);
        if (rule.preselectChoices?.[flag] != null) continue;
        const hit = await resolveChoiceSet(gr, granted.name, ctx, { sourceUuid: rule.uuid, flag, ownerWgId: sourceWgId });
        if (!hit) { ctx.unresolved.push({ owner: granted.name, flag, reason: `granted by ${data.name}; no explicit WG answer; PF2e will ask` }); continue; }
        rule.preselectChoices = { ...(rule.preselectChoices ?? {}), [flag]: hit.value };

        notes.push(`choice ${granted.name}: ${hit.label} (pre-filled via ${data.name}, from ${hit.via})`);
      }
    }
  }
  stampGrantPreselect(rules);
}
async function itemDataFor(entry, folderId, ctx, notes) {
  let data;
  if (entry.custom) {
    const built = customItemData(entry.customInv, entry.customLook ?? {});
    entry.customReport = built.report;
    return built.data;
  }
  if (entry.match) {
    const doc = await fromUuid(entry.match.uuid);
    data = doc.toObject();
    delete data._id;
  } else {
    // Homebrew / unmatched: reuse or create a world item (PLAN section 9).
    const type = entry.packType === "equipment" ? "equipment" : entry.packType;
    let world = game.items.find((i) => {
      const id = i.getFlag(MODULE_ID, "wgContentId");
      if (entry.wgContentId != null) return id === entry.wgContentId;
      return id == null && i.getFlag(MODULE_ID, "homebrew") === true && i.type === type && i.name === entry.name;
    });
    // Planned only: apply() creates the world item after confirmation.
    data = world ? world.toObject() : homebrewItemData(entry, null);
    delete data._id;
    delete data.folder;
  }
  data.flags = foundry.utils.mergeObject(data.flags ?? {}, { [MODULE_ID]: { wgContentId: entry.wgContentId ?? null, kind: entry.kind } });
  if (entry.kind === "equipment" && data.system) {
    data.system.quantity = entry.quantity ?? 1;
    // Runes and material (PLAN 6): WG composes them into the name; matched on the base item.
    if (entry.baseName || entry.runes || entry.material) data.name = entry.name;
    if (entry.runes && data.system.runes) {
      const r = { ...data.system.runes, potency: entry.runes.potency, property: [...entry.runes.property] };
      if (data.type === "weapon") r.striking = entry.runes.striking;
      if (data.type === "armor") r.resilient = entry.runes.resilient;
      data.system.runes = r;
    }
    if (entry.material && data.system.material !== undefined) data.system.material = { type: entry.material.type, grade: entry.material.grade };
  }
  if (entry.kind === "spell" && data.system) {
    // Spellcasting placement and heightening (PLAN 6).
    const base = Number(data.system.level?.value ?? 1);
    const cantrip = (data.system.traits?.value ?? []).includes("cantrip");
    const loc = { value: entry.entryId ?? null };
    if (!cantrip && !entry.focus && entry.rank > base) loc.heightenedLevel = entry.rank;
    if (entry.innate && entry.uses) loc.uses = { value: entry.uses, max: entry.uses };
    data.system.location = { ...(data.system.location ?? {}), ...loc };
  }
  applyKeyAbilityData(entry, data);
  applyFeatSlotData(entry, data);
  if (["ancestry", "heritage", "background", "class", "feat"].includes(entry.kind)) await prefillChoices(data, ctx, notes, entry.name, entry.wgContentId);
  return data;
}

// PF2e opens a ChoiceSet prompt (PickAThingPrompt) for features granted at runtime (class features
// such as Research Field or Muses cannot be pre-filled from outside). A prompt is answered only from
// WG's explicit selection for that feature, or the actor's previous still-legal selection, and only
// when exactly one option fits. Otherwise it stays open for the user; it is recorded as unresolved
// (and, if the user dismisses it, as not applied). It is never answered with a guess.
// Domain Initiate / Domain Focus have no options when WG exported no deity. Close those instead of
// waiting. The watcher stays up for the whole import: class prompts open only after ancestry,
// heritage, and background.

/** True when this ChoiceSet selects a deity document, not sanctification or another Deity (Cleric) prompt. */
export function isDeityItemChoiceSet(rule) {
  const choices = rule?.choices;
  if (choices && typeof choices === "object" && !Array.isArray(choices) && String(choices.itemType ?? "") === "deity") return true;
  const prompt = String(rule?.prompt ?? "");
  return /Prompt\.Deity\b/i.test(prompt) && !/sanctification/i.test(prompt);
}

/** The unique compendium deity whose name is the character's beliefs, or null when none or more than one match. */
export function deityIndexChoice(index, beliefs) {
  const name = String(beliefs ?? "").trim();
  const rows = (index ?? []).filter((row) => row?.type === "deity" && row.uuid);
  if (!name || !rows.length) return null;
  const i = uniqueChoice(rows.map((row) => row.name ?? ""), [name]);
  return i >= 0 ? rows[i] : null;
}

/** Index of the deity whose name is the character's beliefs, when that prompt has exactly one match. */
export function deityPromptChoice(app, beliefs) {
  // "Sanctification" prompts live on the Deity (Cleric) item; their title + item name also contain "Deity".
  if (/sanctification/i.test(String(app?.title ?? ""))) return null;
  const title = `${app?.title ?? ""} ${app?.item?.name ?? ""}`;
  if (!DEITY_PROMPT.test(title) || !String(beliefs ?? "").trim() || !Array.isArray(app?.choices) || !app.choices.length) return null;
  const i = uniqueChoice(app.choices.map((c) => c.label ?? ""), [String(beliefs).trim()]);
  return i >= 0 ? i : null;
}


/** The ChoiceSet flag that selects a deity document on this item, or null. */
export function deitySelectionFlag(item) {
  const rules = item?._source?.system?.rules ?? item?.system?.rules ?? [];
  const rule = rules.find((r) => r?.key === "ChoiceSet" && isDeityItemChoiceSet(r));
  return rule ? (rule.flag ?? defaultFlag(item?.name)) : null;
}

/** The unique deity item on the actor whose name is the character's beliefs, or null. */
export function deityItemOnActor(actor, beliefs) {
  const name = String(beliefs ?? "").trim();
  const rows = [...(actor?.items ?? [])].filter((item) => item?.type === "deity");
  if (!name || !rows.length) return null;
  const i = uniqueChoice(rows.map((item) => item.name ?? ""), [name]);
  return i >= 0 ? rows[i] : null;
}

/**
 * Compendium UUID of the unique deity named in WG beliefs. Prefer the deity item already
 * imported onto the actor so the flag matches that document; otherwise the pack index.
 */
export function resolvedDeityUuid(actor, beliefs, index) {
  const item = deityItemOnActor(actor, beliefs);
  const fromItem = item?._stats?.compendiumSource ?? item?.flags?.core?.sourceId ?? item?.sourceId ?? null;
  if (typeof fromItem === "string" && fromItem.startsWith("Compendium.")) return fromItem;
  return deityIndexChoice(index, beliefs)?.uuid ?? null;
}

/**
 * Write Deity (Cleric)'s rulesSelections.deity after PF2e has granted the feature.
 * prefillChoices never runs on that granted item (only planned ancestry/heritage/
 * background/class/feat documents), and the standalone deity is created first, so
 * the {not:"deity"} ChoiceSet skips the prompt and leaves the flag null (#143).
 */
export async function reconcileDeitySelection(actor, beliefs, index) {
  const uuid = resolvedDeityUuid(actor, beliefs, index);
  if (!actor || !uuid) return false;
  const updates = [];
  for (const item of actor.items ?? []) {
    const flag = deitySelectionFlag(item);
    if (!flag) continue;
    const current = item._source?.flags?.pf2e?.rulesSelections?.[flag]
      ?? item.flags?.pf2e?.rulesSelections?.[flag]
      ?? null;
    if (current === uuid || (current != null && current !== "")) continue;
    updates.push({ _id: item.id, [`flags.pf2e.rulesSelections.${flag}`]: uuid });
  }
  if (!updates.length) return false;
  await actor.updateEmbeddedDocuments("Item", updates, { render: false });
  return true;
}

export function domainPromptWithoutDeity(app) {
  const title = `${app?.title ?? ""} ${app?.item?.name ?? ""}`;
  return DOMAIN_PROMPT.test(title) && emptyChoicePrompt(app);
}

/** A rendered PF2e ChoiceSet with nothing to pick. Closing it is the only way the import can continue. */
export function emptyChoicePrompt(app) {
  return Array.isArray(app?.choices) && app.choices.length === 0;
}

/**
 * Empty prompt for a still-unanswered ChoiceSet whose predicate is not met, such as
 * The Distant Grasp dedicationCantrip (only for Psychic Dedication, #53). Closing it
 * is required so the import can continue, but it is not an unresolved WG choice.
 */
export function inactiveChoicePrompt(app) {
  if (!emptyChoicePrompt(app)) return false;
  const rules = app.item?._source?.system?.rules ?? app.item?.system?.rules ?? [];
  return rules.some((rule) => rule?.key === "ChoiceSet" && rule.selection == null && Array.isArray(rule.predicate) && rule.predicate.length);
}

/** Every explicit WG answer, used when the prompt's item name is not the selection owner. */
export function allChoiceHints(hints) {
  const names = [];
  if (hints instanceof Map) for (const list of hints.values()) for (const name of list) { const raw = String(name); names.push(/^SKILL_[A-Z]+$/.test(raw) ? raw.slice(6).toLowerCase().replace(/(^|_)([a-z])/g, (_, p, x) => (p ? " " : "") + x.toUpperCase()) : name); }
  return names;
}

/** The item that granted `item`, when that relationship is recorded on the actor. */
export function grantOrigin(item, actor) {
  const list = actor?.items ?? actor;
  if (!item || !list) return null;
  const find = (pred) => (typeof list.find === "function" ? list.find(pred) : [...list].find(pred)) ?? null;
  const parentId = item.flags?.pf2e?.grantedBy?.id ?? (typeof item.system?.location === "string" ? item.system.location : null);
  if (parentId) {
    const hit = find((i) => i.id === parentId);
    if (hit) return hit;
  }
  return find((p) => Object.values(p.flags?.pf2e?.itemGrants ?? {}).some((v) => v?.id === item.id));
}

/** Index of the one label whose slug equals a hint, or null when none or more than one match. */
export function exactUniqueHintIndex(labels, hintNames) {
  const hints = new Set((hintNames ?? []).map((n) => sluggify(n)).filter(Boolean));
  const hits = (labels ?? []).map((label, i) => (hints.has(sluggify(label)) ? i : -1)).filter((i) => i >= 0);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * A usable index into a prompt's choices, or null. ctx.pick returns null when WG has answers
 * for the owner but none fits; in JS `null >= 0` is true, so callers must not compare directly.
 */
export function validChoiceIndex(i, choices) {
  return Number.isInteger(i) && i >= 0 && i < (choices?.length ?? 0) ? i : null;
}

/** Resolve the WG owner for a runtime-granted prompt.
 * PF2e grants such as Adopted Ancestry are separate items without a WG content id,
 * but their parent item is the imported WG feature that owns the answer. */
export function promptHintOwner(app, ctx) {
  const item = app?.item;
  const owner = item?.name ?? app?.options?.item?.name ?? "";
  const ownerWgId = item?.flags?.[MODULE_ID]?.wgContentId ?? null;
  const direct = ctx.specific?.(owner, ownerWgId) ?? [];
  if (direct.length) return { owner, ownerWgId, specific: direct };

  // item.actor is set at Foundry runtime; ctx.actor covers unit tests and imports
  // where the prompt item is a plain object. grantOrigin also checks location and itemGrants.
  const parent = grantOrigin(item, item?.actor) ?? grantOrigin(item, ctx?.actor);
  const parentName = parent?.name ?? "";
  const parentWgId = parent?.flags?.[MODULE_ID]?.wgContentId ?? null;
  const parentHints = parentName ? (ctx.specific?.(parentName, parentWgId) ?? []) : [];
  if (parentHints.length) return { owner, ownerWgId, specific: parentHints, hintOwner: parentName, hintOwnerWgId: parentWgId };
  return { owner, ownerWgId, specific: direct };
}

export function watchPrompts(ctx, notes) {
  const seen = new Set();
  const emptySince = new Map();
  let domainWarned = false;
  const tick = () => {
    for (const app of foundry.applications?.instances?.values?.() ?? []) {
      if (!Array.isArray(app.choices) || !app.rendered) continue;
      const labels = app.choices.map((c) => c.label ?? "");
      const signature = `${app.title ?? ""}|${app.item?.name ?? ""}|${labels.join("|")}`;
      const owner = app.item?.name ?? app.options?.item?.name ?? "";
      if (emptyChoicePrompt(app)) {
        // Filter-based ChoiceSets (Kinetic Gate element/impulses, #52) often render
        // empty for a tick. Closing them immediately lets PF2e default (Air Gate).
        const hinted = (ctx.specific?.(owner)?.length || allChoiceHints(ctx.hints).length);
        if (hinted && !inactiveChoicePrompt(app) && !domainPromptWithoutDeity(app)) {
          const first = emptySince.get(signature) ?? Date.now();
          emptySince.set(signature, first);
          if (Date.now() - first < 1200) continue;
        }
        if (!seen.has(signature)) {
          seen.add(signature);
          if (inactiveChoicePrompt(app)) {
            // Predicate-gated ChoiceSet with no options (e.g. dedicationCantrip on a full Psychic).
          } else if (domainPromptWithoutDeity(app)) {
            if (!domainWarned) {
              domainWarned = true;
              const named = ctx.specific(owner)[0] ?? ctx.specific("Domain")[0] ?? ctx.specific("domains")[0] ?? null;
              ctx.unresolved.push({ owner: owner || app.title, flag: null, reason: named ? `WG chose ${named}; no deity imported, so this prompt has no options` : "no deity imported; domain prompt has no options" });
              ui.notifications?.warn?.(`Wanderer's Guide import: ${app.title || "domain choice"} has no options without a deity; left unresolved`);
            }
          } else {
            ctx.unresolved.push({ owner: owner || app.title, flag: null, reason: "PF2e choice prompt has no options; left unresolved" });
            ui.notifications?.warn?.(`Wanderer's Guide import: ${app.title || owner || "choice"} has no options; left unresolved`);
          }
        }
        app.close?.();
        continue;
      }
      if (seen.has(signature)) continue;
      seen.add(signature);
      const hintOwner = promptHintOwner(app, ctx);
      const specific = hintOwner.specific;
      const pickOwner = hintOwner.hintOwner ?? owner;
      const pickOwnerWgId = hintOwner.hintOwnerWgId ?? hintOwner.ownerWgId;
      let i = null;
      let via = "WG selection";
      // Beliefs are the source of truth for the deity document ChoiceSet. Do not let a
      // "Holy" sanctification hint (filed under WG's Deity feature) fill this prompt.
      const deity = deityPromptChoice(app, ctx.beliefs);
      if (deity != null) { i = deity; via = "WG deity"; ctx.markHintUsed?.(app.choices[i].label); }
      if (i == null) i = specific.length ? ctx.pick(pickOwner, labels, pickOwnerWgId) : null;
      // Granted items (Adopted Ancestry) often have no wgContentId; parent hints are in promptHintOwner.
      if (i == null && hintOwner.ownerWgId == null) {
        i = exactUniqueHintIndex(labels, allChoiceHints(ctx.hints));
      }
      // Runtime Clan Weapon is granted by ancestry and is not a planned ChoiceSet, so
      // resolveChoiceSet never sees it. Prefer an explicit WG feat (Clan Pistol), then a
      // unique PHYSICAL_FEATURE_NAMES grant (Clan Dagger) (#22).
      if (i == null) {
        const featIdx = uniqueFeatOption(labels, ctx.featNames);
        if (featIdx != null) { i = featIdx; via = "WG feat"; }
      }
      if (i == null) {
        const fixedLabel = uniqueFixedChoice(labels, ctx.fixedNames);
        if (fixedLabel) {
          const idx = labels.findIndex((label) => label === fixedLabel);
          if (idx >= 0) { i = idx; via = "WG fixed grant"; }
        }
      }
      // Fresh imports may not yet have ctx.actor, and Fire Gate impulse prompts store their
      // answers on Kinetic Gate. Consume one unique unused hint from any remaining owner.
      if (i == null) {
        // hints.keys is a non-enumerable Map of selection keys, not Map.prototype.keys.
        for (const [slug] of ctx.hints ?? []) {
          if (!ctx.available?.(slug)?.length) continue;
          const idx = ctx.pick(slug, labels);
          if (idx != null) { i = idx; break; }
        }
      }
      if (i == null && !specific.length) {
        const src = app.item?._stats?.compendiumSource ?? app.item?.sourceId ?? null;
        const prev = Object.values(ctx.previous.get(src) ?? {});
        const hits = app.choices.map((c, k) => (prev.some((v) => JSON.stringify(v) === JSON.stringify(c.value)) ? k : -1)).filter((k) => k >= 0);
        if (hits.length === 1) { i = hits[0]; via = "existing Foundry selection"; }
      }
      i = validChoiceIndex(i, app.choices);
      if (i != null && via === "WG selection") {
        const choice = app.choices[i];
        if (typeof choice.value === "string" && choice.value.startsWith("Compendium.")) {
          for (const hint of specific) {
            if (matchChoice([choice.label], [hint]) < 0) continue;
            const chosen = ctx.resolvedChoices.get(sluggify(hint)) ?? new Set();
            chosen.add(choice.value);
            ctx.resolvedChoices.set(sluggify(hint), chosen);
          }
        }
        ctx.unresolved = ctx.unresolved.filter((u) => u.owner !== owner); }
      if (i != null) { notes.push(`choice ${app.title}: ${app.choices[i].label} (prompt answered from ${via})`); app.selection = app.choices[i]; app.close(); continue; }
      const rec = { owner: owner || app.title, flag: null, reason: "PF2e prompt shown to the user (no explicit WG answer)" };
      ctx.unresolved.push(rec);
      ui.notifications?.warn?.(`Wanderer's Guide import needs your choice: ${app.title}`);
      const close = app.close.bind(app);
      app.close = async (...a) => { rec.reason = app.selection ? `user chose ${app.selection.label ?? app.selection.value}` : "prompt dismissed; PF2e did not apply this choice"; rec.resolvedByUser = !!app.selection; return close(...a); };
    }
  };
  const timer = setInterval(tick, 200);
  return () => clearInterval(timer);
}

function openChoicePrompts() {
  return [...(foundry.applications?.instances?.values?.() ?? [])].filter(
    (app) => app.rendered && Array.isArray(app.choices) && app.choices.length > 0,
  );
}

/** Block until every PF2e ChoiceSet dialog raised during apply has been answered or dismissed. */
export async function waitForOpenChoicePrompts({ pollMs = 200, timeoutMs = 60 * 60 * 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!openChoicePrompts().length) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const titles = openChoicePrompts().map((a) => a.title ?? a.item?.name ?? "choice").join(", ");
  throw new Error(`Timed out waiting for PF2e choice prompts: ${titles}`);
}

/** Block until the linked familiar has the minimum abilities WG did not export. */
export async function waitForFamiliarAbilities(familiarId, familiarSpec, { pollMs = 400, timeoutMs = 60 * 60 * 1000 } = {}) {
  const need = familiarAbilityMinimum(familiarSpec);
  if (!familiarId || need === 0) return null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = game.actors?.get?.(familiarId) ?? null;
    if (doc && familiarAbilitiesSatisfied(familiarSpec, doc)) return doc;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out waiting for familiar abilities (${familiarAbilityCount(game.actors?.get?.(familiarId))}/${need})`);
}
// ---- Summaries for dry-run diff and parity -------------------------------------------------
export function summarizeActor(actor) {
  if (!actor) return null;
  const entries = new Map(actor.items.filter((i) => i.type === "spellcastingEntry").map((i) => [i.id, i]));
  return {
    name: actor.name,
    level: actor.level ?? actor.system.details.level.value,
    hpMax: actor.system.attributes.hp.max,
    attributes: Object.fromEntries(Object.entries(actor.system.abilities ?? {}).map(([k, v]) => [k, v.mod])),
    languages: [...(actor.system.details.languages?.value ?? []), ...String(actor.system.details.languages?.details ?? "").split(",").map((l) => sluggify(l)).filter(Boolean)],
    items: actor.items.map((i) => {
      const kind = i.getFlag(MODULE_ID, "kind") ?? null;
      const en = entries.get(i.system.location?.value);
      const ru = i.system.runes;
      return {
        type: i.type, name: i.name, slug: i.system.slug || sluggify(i.name), kind,
        wgContentId: i.getFlag(MODULE_ID, "wgContentId") ?? null,
        ours: kind != null || i.getFlag(MODULE_ID, "wgContentId") !== undefined,
        rank: i.type === "spell" ? Number(i.system.location?.heightenedLevel ?? i.system.level?.value) : null,
        entryMode: en ? en.system.prepared?.value ?? null : null,
        runes: ru ? { potency: ru.potency ?? 0, striking: ru.striking ?? 0, resilient: ru.resilient ?? 0, property: [...(ru.property ?? [])] } : null,
        material: i.system.material?.type ? { type: i.system.material.type, grade: i.system.material.grade } : null,
      };
    }),
  };
}
const findActor = (plan, host) => game.actors.find((a) => a.getFlag(MODULE_ID, "wgId") === plan.wgId && a.getFlag(MODULE_ID, "host") === host);

function actorByWgId(wgId) {
  const id = Number(wgId);
  return game.actors.find((a) => a.getFlag(MODULE_ID, "wgId") === id || a.getFlag(MODULE_ID, "wgId") === wgId) ?? null;
}

/**
 * Live golden capture for test/fixtures/pcs/<id>.foundry.json.
 * Requires the WG v4 export (same shape as the sanitized fixture) and an imported actor in this world.
 * Saves a JSON download; does not synthesize UUIDs.
 */
export async function captureGoldenFromWorld(wgId, exp, { matchCatalog = null, download = true } = {}) {
  if (!exp) throw new Error("captureGoldenFromWorld needs the WG v4 export for this PC");
  const plan = buildPlan(exp);
  const catalogInfo = unwrapCatalog(matchCatalog ?? await loadMatchCatalog());
  const index = await compendiumIndex();
  const matched = matchEntries(plan.entries, index, { catalog: catalogInfo.catalog });
  const actorDoc = actorByWgId(wgId) ?? actorByWgId(plan.wgId);
  if (!actorDoc) throw new Error(`No imported actor with flags.${MODULE_ID}.wgId = ${wgId}. Import the PC first.`);
  const payload = formatFoundryGolden({
    index: relevantIndexRows(matched),
    actor: summarizeActor(actorDoc),
    foundry: game.release?.version ?? game.version ?? "v14",
    pf2e: game.system?.version ?? "unknown",
  });
  const errors = validateFoundryGolden(payload);
  if (errors.length) throw new Error(`Golden capture invalid: ${errors.join("; ")}`);
  if (download && globalThis.document) {
    const blob = new Blob([stringifyFoundryGolden(payload)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${wgId}.foundry.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  return payload;
}

/** Dry run (PLAN 8): what an import would change. Reads only; nothing is created or written. */
export async function previewImport(exp, { host, matchCatalog = null, downtimeCatalog = null, api = null } = {}) {
  const p = await planImport(exp, { host, matchCatalog, downtimeCatalog, api });
  return { plan: p.plan, diff: p.diff, misses: p.misses, actor: p.actor, coverage: p.coverage, unresolved: p.ctx.unresolved, review: reviewHtml(p) };
}

export function diffHtml(plan, diff, misses) {
  const li = (xs) => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "<p>none</p>");
  return `<h3>WG preview: ${esc(plan.name)} (${diff.insert ? "Insert" : "Update"})</h3>`
    + (diff.fields.length ? `<p>Field changes:</p><ul>${diff.fields.map((f) => `<li>${esc(f.field)}: ${esc(JSON.stringify(f.from))} &rarr; ${esc(JSON.stringify(f.to))}</li>`).join("")}</ul>` : "<p>No field changes.</p>")
    + `<p>Add (${diff.add.length}):</p>${li(diff.add)}<p>Remove (${diff.remove.length}):</p>${li(diff.remove)}<p>Unchanged: ${diff.keep.length}. Would become homebrew: ${misses.length}.</p>`;
}
export function parityHtml(name, parity) {
  return `<h4>Parity check</h4><p>${parity.ok ? "All checks match the export." : `${parity.failed.length} of ${parity.rows.length} checks differ:`}</p>`
    + (parity.failed.length ? `<ul>${parity.failed.map((r) => `<li>${esc(r.check)}: WG ${esc(JSON.stringify(r.wg))}, Foundry ${esc(JSON.stringify(r.foundry))}</li>`).join("")}</ul>` : "");
}

// ---- Safe apply (AMBA_REUSE_PLAN section 5) -------------------------------------------------
// importCharacter runs in two phases:
//   1. plan: export -> plan -> compendium match -> every item's data built and validated. No writes.
//   2. apply (only after `confirm` returns true): snapshot the actor, create the replacements, and only
//      then delete the old module-managed items. Any error restores the snapshot (or keeps a
//      "(WG backup)" actor when the restore itself fails) and removes world items this run created.
// `failAfter` (number of items) injects a failure part-way through item creation for tests.

/** Items this module manages on `actor`, plus everything PF2e granted from them. */
export function managedTree(items) {
  const list = [...items];
  const flag = (i, k) => i.getFlag?.(MODULE_ID, k) ?? i.flags?.[MODULE_ID]?.[k];
  const ours = new Set(list.filter((i) => flag(i, "wgContentId") !== undefined || flag(i, "kind")).map((i) => i.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const i of list) {
      const g = i.flags?.pf2e?.grantedBy?.id;
      if (g && ours.has(g) && !ours.has(i.id)) { ours.add(i.id); grew = true; }
      // ABC features (Alchemy, Cat Fall) point at their class/background through system.location.
      const loc = i.system?.location;
      if (typeof loc === "string" && ours.has(loc) && !ours.has(i.id)) { ours.add(i.id); grew = true; }
      // Some grants are only recorded on the parent's flags.pf2e.itemGrants.
      if (ours.has(i.id)) for (const v of Object.values(i.flags?.pf2e?.itemGrants ?? {})) if (v?.id && !ours.has(v.id)) { ours.add(v.id); grew = true; }
    }
  }
  return ours;
}

/** Items explicitly granted by an item that is not in `old` (i.e. created by this run). */
export function explicitGrants(items, old) {
  const list = [...items];
  const byId = new Map(list.map((i) => [i.id, i]));
  const run = new Set(list.filter((i) => !old.has(i.id)).map((i) => i.id));
  const out = [];
  for (const i of list) {
    if (!run.has(i.id)) continue;
    let parent = null;
    const by = i.flags?.pf2e?.grantedBy?.id;
    if (by && run.has(by)) parent = byId.get(by);
    const loc = i.system?.location;
    if (!parent && typeof loc === "string" && run.has(loc)) parent = byId.get(loc);
    if (!parent) parent = list.find((q) => run.has(q.id) && Object.values(q.flags?.pf2e?.itemGrants ?? {}).some((v) => v?.id === i.id)) ?? null;
    if (parent && parent.id !== i.id) out.push({ item: i, parent });
  }
  return out;
}

/**
 * Order entries so static GrantItem dependencies are created first. PF2e also
 * evaluates actor-dependent ChoiceSets against the actor as it exists at the
 * time an item is created, so those entries are isolated into their own
 * batches by applyImport below.
 */
export function dependencyOrder(entries) {
  const byUuid = new Map(entries.filter((e) => e.match?.uuid).map((e) => [e.match.uuid, e]));
  const deps = new Map(entries.map((e) => [e, new Set()]));
  for (const e of entries) {
    for (const rule of e.data?.system?.rules ?? []) {
      if (rule?.key !== "GrantItem" || typeof rule.uuid !== "string") continue;
      const parent = byUuid.get(rule.uuid);
      if (parent && parent !== e) deps.get(e).add(parent);
    }
  }
  const out = [];
  const remaining = new Set(entries);
  while (remaining.size) {
    const ready = [...remaining].filter((e) => [...deps.get(e)].every((d) => !remaining.has(d)));
    const batch = ready.length ? ready : [...remaining].slice(0, 1); // cycle: preserve source order
    for (const e of batch) { remaining.delete(e); out.push(e); }
  }
  return out;
}

/** True when this rule's legal options are only known once the actor exists. */
export function ruleDependsOnActor(rule) {
  if (!["ChoiceSet", "GrantItem"].includes(rule?.key)) return false;
  if (Array.isArray(rule.predicate) && rule.predicate.length) return true;
  if (rule.key !== "ChoiceSet") return false;
  const choices = rule.choices;
  if (typeof choices === "string") return true;
  if (choices && typeof choices === "object" && !Array.isArray(choices)) {
    if (choices.ownedItems || choices.attacks || choices.unarmedAttacks) return true;
    return Array.isArray(choices.filter) && choices.filter.some((x) => typeof x === "string" && !/^(item|parent):/.test(x));
  }
  return false;
}

/** True when PF2e needs prior actor state to evaluate this item's rules. */
export function dependsOnActor(entry) {
  return (entry.data?.system?.rules ?? []).some(ruleDependsOnActor);
}

const SELECTION_GRANT = /^\{item\|flags\.(?:system|pf2e)\.rulesSelections\.([^}]+)\}$/;

/** Copy a fixed ChoiceSet answer onto the GrantItem that reads that flag, so PF2e grants the child without a prompt. */
export function stampGrantPreselect(rules) {
  if (!Array.isArray(rules)) return;
  const selected = new Map();
  for (const rule of rules) {
    if (rule?.key !== "ChoiceSet" || rule.selection == null || ruleDependsOnActor(rule) || !rule.flag) continue;
    selected.set(rule.flag, rule.selection);
  }
  for (const rule of rules) {
    if (rule?.key !== "GrantItem" || ruleDependsOnActor(rule)) continue;
    const flag = String(rule.uuid ?? "").match(SELECTION_GRANT)?.[1];
    if (!flag || !selected.has(flag) || rule.preselectChoices?.[flag] != null) continue;
    rule.preselectChoices = { ...(rule.preselectChoices ?? {}), [flag]: selected.get(flag) };
  }
}

/**
 * Match an unresolved WG entry to a unique item explicitly granted during the
 * current run, using only the reviewed canonical aliases. No name similarity
 * or first-candidate fallback is allowed.
 */
export function runtimeGrantMatch(entry, grants, catalog = null) {
  const cat = normalizeMatchCatalog(catalog);
  const aliases = [...(cat.aliases.get(`${entry.packType ?? entry.kind}:${entry.slug}`) ?? []), ...(cat.aliases.get(`*:${entry.slug}`) ?? [])].map((a) => a.target);
  if (!aliases.length) return null;
  const hits = grants.filter(({ item }) => aliases.includes(sluggify(item.name)));
  return hits.length === 1 ? hits[0] : null;
}

/** The one feat or action PF2e already granted under this entry's exact slug, if there is exactly one. */
export function exactSlugGrant(entry, grants) {
  if (entry.kind !== "feat") return null;
  const hits = grants.filter(({ item }) => {
    if (!["feat", "action"].includes(item.type)) return false;
    return (item.system?.slug || sluggify(item.name)) === entry.slug;
  });
  if (hits.length === 1) return hits[0];
  // A class feature often grants both the feat and the action it creates (Base Kinesis, #52).
  // Two distinct feats of the same name stay ambiguous.
  if (hits.length === 2) {
    const feats = hits.filter(({ item }) => item.type === "feat");
    const actions = hits.filter(({ item }) => item.type === "action");
    if (feats.length === 1 && actions.length === 1) {
      const feat = feats[0], action = actions[0];
      const parentOf = (g) => g.parent?.id ?? g.parent?.name ?? g.parent ?? null;
      const grantedBy = action.item?.flags?.pf2e?.grantedBy?.id;
      const sameParent = parentOf(feat) && parentOf(feat) === parentOf(action);
      if (sameParent || grantedBy === feat.item.id) return feat;
    }
  }
  return null;
}

/** True when a grant selected something other than WG's answer. An empty selection did not fix the choice. */
export function grantFixedChoice(hints, selections, itemName) {
  if (!hints?.length || !selections?.length) return false;
  const matched = hints.some((hint) => selections.some((value) => selectionMatchesHint(value, hint)) || sluggify(itemName).includes(sluggify(hint)));
  return !matched;
}

function selectionMatchesHint(value, hint) {
  const wanted = sluggify(hint);
  if (!wanted) return false;
  if (typeof value === "string") {
    const skillPath = /^system\.skills\.([a-z-]+)(?:\.rank)?$/.exec(value);
    if (skillPath) return skillPath[1] === wanted;
    const got = sluggify(value.replace(/ \([^()]+\)$/, ""));
    return got === wanted || got === `${wanted}-dragon` || wanted === `${got}-dragon`;
  }
  if (value && typeof value === "object") return Object.values(value).some((part) => selectionMatchesHint(part, hint));
  return false;
}

export function reconcileRuntimeGrants(entries, grants, unresolved = null, catalog = null, resolvedChoices = new Map()) {
  for (const e of entries) {
    if (e.custom || e.coveredBy || !e.unresolved || e.match) continue;
    const chosen = resolvedChoices.get(e.slug);
    const evidenced = chosen?.size === 1 ? grants.filter(({ item }) => chosen.has(item._stats?.compendiumSource ?? item.flags?.core?.sourceId)) : [];
    const hit = runtimeGrantMatch(e, grants, catalog) ?? exactSlugGrant(e, grants) ?? (evidenced.length === 1 ? evidenced[0] : null);
    if (!hit) continue;
    delete e.unresolved;
    e.coveredBy = hit.item.name;
    e.coverageReason = `covered by PF2e grant from ${hit.parent.name}`;
    e.outcome = "granted";
    e.grantedBy = hit.parent.name;
    e.itemId = hit.item.id;
    if (unresolved) {
      for (let i = unresolved.length - 1; i >= 0; i--) {
        if (unresolved[i].owner === `${e.kind}: ${e.name}`) unresolved.splice(i, 1);
      }
    }
  }
  return entries;
}

/** Explain duplicate item names without treating valid PF2e grant pairs as errors. */
export function duplicateItemDiagnostics(items) {
  const all = [...(items ?? [])];
  const byId = new Map(all.map((item) => [item.id, item]));
  const groups = new Map();
  for (const item of all) {
    const key = `${item.type ?? ""}:${item.system?.slug ?? sluggify(item.name)}`;
    const group = groups.get(key) ?? groups.set(key, []).get(key);
    group.push(item);
  }
  return [...groups].filter(([, group]) => group.length > 1).map(([key, group]) => {
    const grantPairs = group.filter((i) => {
      const parentId = i.flags?.pf2e?.grantedBy?.id;
      return typeof parentId === "string" && byId.has(parentId);
    });
    const accounted = new Set();
    for (const item of grantPairs) {
      accounted.add(item.id);
      accounted.add(item.flags.pf2e.grantedBy.id);
    }
    return {
      key,
      items: group.map((i) => ({ id: i.id, name: i.name, type: i.type, source: i._stats?.compendiumSource ?? i.flags?.core?.sourceId ?? null, grantedBy: i.flags?.pf2e?.grantedBy?.id ?? null })),
      expectedGrantPair: grantPairs.length > 0 && group.every((i) => accounted.has(i.id)),
    };
  });
}

/**
 * Some WG features are headings inside a PF2e feature rather than standalone
 * documents. Keep those source paths visible without manufacturing a homebrew
 * item. The relationship is resolved by names at runtime so a future PF2e
 * standalone document still wins through the normal compendium matcher.
 */
export function coverFeatureGaps(entries, actor = null, index = []) {
  const rules = [{ wg: "spark-transcendence", pf2e: "divine-spark-and-ikons", label: "Divine Spark and Ikons" }, { wg: "healing-font", pf2e: "divine-font", label: "Divine Font" }, { wg: "domains", pf2e: "domain-initiate", label: "Domain Initiate" }];
  for (const entry of entries) {
    if (entry.match) continue;
    const rule = rules.find((x) => x.wg === sluggify(entry.name));
    if (rule) {
      const source = entries.find((e) => e.match && sluggify(e.name).startsWith(rule.pf2e)) ?? [...(actor?.items ?? [])].find((i) => sluggify(i.name).startsWith(rule.pf2e)) ?? index.find((i) => sluggify(i.name).startsWith(rule.pf2e));
      if (source) { entry.coveredBy = source.name; entry.coverageReason = "covered by PF2e " + rule.label; }
      else if (rule.wg === "spark-transcendence") entry.unresolved = "PF2e gap: no standalone item or covering Divine Spark and Ikons feature was found";
      continue;
    }
    // WG lists Kinetic Element (Fire) and Impulse Junction (Fire) as feats; PF2e stores those
    // as roll options on Fire Gate, not standalone items (#52).
    const gate = String(entry.name ?? "").match(/^(?:Kinetic Element|Impulse Junction) \((.+)\)$/i);
    if (!gate) continue;
    const gateName = `${gate[1]} Gate`;
    const gateSlug = sluggify(gateName);
    const source = entries.find((e) => e.match && sluggify(e.name) === gateSlug)
      ?? [...(actor?.items ?? [])].find((i) => sluggify(i.name) === gateSlug)
      ?? index.find((i) => sluggify(i.name) === gateSlug);
    if (source) { entry.coveredBy = source.name ?? gateName; entry.coverageReason = `covered by PF2e ${gateName}`; }
  }
  return entries;
}

/** Same compendium source, or (when WG's entry has no match of that item type) the same slug. No prefix or fuzzy matching. */
export function sameThing(entry, item) {
  // Equipment is never deduped by slug here (several items can share one); only character-building kinds.
  if (entry.kind === "equipment" || !(KIND_TYPES[entry.kind] ?? []).includes(item.type)) return false;
  const src = item._stats?.compendiumSource ?? item.flags?.core?.sourceId ?? null;
  if (entry.match?.uuid && src) return src === entry.match.uuid;
  const slug = item.system?.slug || sluggify(item.name);
  return slug === entry.slug && (!entry.match || entry.match.type !== item.type);
}
export class InjectedFailure extends Error {}

const nextMappedId = (map, id) => (typeof id === "string" && map.has(id) ? map.get(id) : id);

/** Rewrite embedded-item links that point at an id this batch had to change. */
export function rewriteItemIdLinks(data, map) {
  if (!data || !map?.size) return;
  const system = data.system;
  if (system) {
    if (typeof system.containerId === "string") system.containerId = nextMappedId(map, system.containerId);
    if (typeof system.location === "string") system.location = nextMappedId(map, system.location);
    else if (typeof system.location?.value === "string") system.location.value = nextMappedId(map, system.location.value);
    for (const rule of system.rules ?? []) {
      if (typeof rule?.selection === "string") rule.selection = nextMappedId(map, rule.selection);
      for (const [key, value] of Object.entries(rule?.preselectChoices ?? {})) rule.preselectChoices[key] = nextMappedId(map, value);
    }
  }
  const pf2e = data.flags?.pf2e;
  if (pf2e?.grantedBy && typeof pf2e.grantedBy.id === "string") pf2e.grantedBy.id = nextMappedId(map, pf2e.grantedBy.id);
  for (const grant of Object.values(pf2e?.itemGrants ?? {})) if (typeof grant?.id === "string") grant.id = nextMappedId(map, grant.id);
  for (const [key, value] of Object.entries(pf2e?.rulesSelections ?? {})) pf2e.rulesSelections[key] = nextMappedId(map, value);
}

/**
 * Foundry 14.371 rejects create with keepId when that _id is already in the parent collection.
 * `taken` is every id already on the actor plus ids claimed earlier in this batch.
 * An id that another doc in the batch still uses is left in place; only the duplicate is minted.
 * An id nobody in the batch keeps is remapped, and links follow it.
 * `randomID` must be foundry.utils.randomID so the new value is a valid 16-character id.
 * Mutates `docs`. Returns old id -> new id for ids that moved and were not kept.
 */
export function retargetTakenIds(docs, taken, randomID) {
  const used = new Set(taken ?? []);
  const map = new Map();
  for (const d of docs ?? []) {
    if (!d?._id) continue;
    if (!used.has(d._id)) { used.add(d._id); continue; }
    const previous = d._id;
    let next;
    do { next = randomID(); } while (!next || used.has(next));
    d._id = next;
    used.add(next);
    if (!(docs ?? []).some((other) => other._id === previous)) map.set(previous, next);
  }
  for (const d of docs ?? []) rewriteItemIdLinks(d, map);
  return map;
}

/** Point not-yet-created plan rows at ids rewritten by retargetTakenIds. */
function retargetPlannedIds(matched, map) {
  if (!map?.size) return;
  for (const e of matched ?? []) {
    if (e.entryId) e.entryId = nextMappedId(map, e.entryId);
    const data = e.data;
    if (!data) continue;
    if (data._id) data._id = nextMappedId(map, data._id);
    rewriteItemIdLinks(data, map);
  }
}

const PORTRAIT_MIME_EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg", "image/bmp": "bmp", "image/tiff": "tiff", "image/avif": "avif", "image/apng": "apng" };

/** File extension for bytes Foundry will accept. Null when the body is not a known image. */
export function extensionFromImageBytes(bytes, mime) {
  const fromMime = PORTRAIT_MIME_EXT[String(mime ?? "").split(";")[0].trim().toLowerCase()];
  if (fromMime) return fromMime;
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 && b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) return "avif";
  return null;
}

/**
 * Copy an extensionless portrait (Google thumbnails, and similar) into the world's Data folder.
 * Google thumbnail hosts often omit CORS headers, so this fetch fails in the browser and the caller
 * falls back to the default image. Returns a Foundry path such as `wg-avatars/81.jpg`, or null.
 */
export async function localizePortrait(wgId, url) {
  const FP = globalThis.foundry?.applications?.apps?.FilePicker ?? globalThis.FilePicker;
  if (!FP?.upload || typeof fetch !== "function") return null;
  let res;
  try { res = await fetch(url); } catch { return null; }
  if (!res?.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  const ext = extensionFromImageBytes(buf, res.headers?.get?.("content-type"));
  if (!ext || !buf.length) return null;
  const safeId = String(wgId ?? "portrait").replace(/[^\w.-]+/g, "_") || "portrait";
  const type = ext === "jpg" ? "image/jpeg" : ext === "svg" ? "image/svg+xml" : `image/${ext}`;
  const file = new File([buf], `${safeId}.${ext}`, { type });
  try {
    if (FP.createDirectory) await FP.createDirectory("data", "wg-avatars", { notify: false }).catch(() => {});
    const uploaded = await FP.upload("data", "wg-avatars", file, {}, { notify: false });
    return uploaded?.path ?? (typeof uploaded === "string" ? uploaded : null);
  } catch (err) {
    console.warn(`${MODULE_ID} | could not save portrait`, err);
    return null;
  }
}

export function forcedFields(plan, host, actor, existing) {
  const keepImg = actor?.img && !/mystery-man|default-icons/.test(actor.img) ? actor.img : null;
  const resolved = resolveImageUrl(plan.imageUrl, host);
  // An extensionless URL is rejected by Foundry 14. Use a local copy when the importer saved one.
  const direct = resolved && imageUrlFoundryAccepts(resolved) ? resolved : null;
  const img = plan.localImage || direct || keepImg || FALLBACK_IMG;
  const forced = {
    name: plan.name,
    img,
    "prototypeToken.name": plan.name,
    "prototypeToken.texture.src": img,
    "system.details.level.value": plan.level,
    // PF2e silently drops language slugs it does not know (e.g. WG's "pahtra"), so those go into the
    // free-text languages field instead of being lost.
    "system.details.languages.value": plan.languages.filter((l) => l in (globalThis.CONFIG?.PF2E?.languages ?? {})),
    "system.details.languages.details": plan.languages.filter((l) => !(l in (globalThis.CONFIG?.PF2E?.languages ?? {}))).map((l) => l.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())).join(", "),
    // Forced values from WG (PLAN 7.2). Attributes are set as manual modifiers.
    "system.build.attributes.manual": true,
    ...Object.fromEntries(Object.entries(plan.attributes).map(([k, v]) => [`system.abilities.${k}.mod`, v])),
  };
  if (plan.keyAbility) forced["system.details.keyability.value"] = plan.keyAbility;
  // Currency and hero points are initialized from WG, but existing Foundry runtime
  // state remains authoritative on re-import.
  if (!existing) {
    Object.assign(forced, Object.fromEntries(Object.entries(plan.coins ?? {}).map(([k, v]) => [`system.currency.${k}`, v])));
    forced["system.resources.heroPoints.value"] = plan.heroPoints ?? 0;
  }
  return forced;
}

/** Phase 1: everything an import needs, computed without writing to the world. */
export async function planImport(exp, { host, matchCatalog = null, downtimeCatalog = null, api = null } = {}) {
  const plan = appendDefaultExplorationActivities(buildPlan(exp), exp);
  let downtimeRows = downtimeCatalog;
  let downtimeWarning = null;
  if (downtimeRows == null && api) {
    try { downtimeRows = await findDowntimeActivities(api); }
    catch (err) { downtimeRows = []; downtimeWarning = `Downtime catalog could not be loaded: ${err.message}`; }
  }
  if (downtimeRows) plan.entries.push(...downtimePlanEntries(downtimeRows));
  const index = await compendiumIndex();
  const catalogInfo = unwrapCatalog(matchCatalog);
  const catalog = normalizeMatchCatalog(catalogInfo.catalog);
  const matched = matchEntries(plan.entries, index, { catalog });
  for (const entry of matched) if (entry.kind === "class") entry.keyAbility = plan.keyAbility;
  for (const entry of matched) {
    if (entry.kind !== "downtime-activity" || entry.match || entry.via === "ambiguous") continue;
    entry.unresolved = "no unambiguous PF2e action match; left unresolved (no homebrew copy created)";
  }
  coverFeatureGaps(matched, findActor(plan, host) ?? null, index);
  const misses = missReport(matched);
  const actor = findActor(plan, host) ?? null;
  const ctx = choiceContext(exp, plan, index, actor, { semanticSuffixes: catalog.semanticSuffixes, catalog });
  for (const s of plan.structural ?? []) ctx.unresolved.push({ owner: `${s.kind}: ${s.name}`, flag: null, status: s.status, reason: s.reason });
  for (const e of matched) if (e.kind === "downtime-activity" && e.unresolved) ctx.unresolved.push({ owner: `downtime-activity: ${e.name}`, flag: null, reason: e.unresolved });
  if (plan.familiar && familiarAbilityMinimum(plan.familiar) > 0) {
    const need = familiarAbilityMinimum(plan.familiar);
    ctx.unresolved.push({
      owner: `familiar: ${plan.familiar.name}`,
      flag: null,
      reason: need > 1
        ? `Wanderer's Guide did not export familiar abilities; add the patron ability and one player-selected familiar ability (${need} total) before the import finishes`
        : "Wanderer's Guide did not export familiar abilities; add them in the familiar-ability browser before the import finishes",
    });
  }
  const notes = [];
  const problems = [];
  // Spellcasting entries get their ids now so spells can point at them.
  const entryIds = {};
  const entryData = spellcastingPlan(exp).map((se) => {
    if (se.unresolved) ctx.unresolved.push({ owner: se.name, flag: null, reason: se.unresolved });
    const _id = foundry.utils.randomID();
    entryIds[se.key] = _id;
    const slots = {};
    for (let r = 0; r <= 10; r++) { const n = se.slots[r] ?? 0; slots[`slot${r}`] = { max: n, value: n, prepared: [] }; }
    return { _id, name: se.name, type: "spellcastingEntry", system: { ability: { value: se.ability ?? "" }, tradition: { value: se.tradition ?? "" }, prepared: { value: se.mode, flexible: false }, showSlotlessLevels: { value: false }, slots }, flags: { [MODULE_ID]: { kind: "spellcasting", wgSource: se.key } } };
  });
  for (const e of matched) if (e.kind === "spell") {
    // No silent fallback to the first entry: a spell whose WG casting source has no entry is unresolved.
    e.entryId = entryIds[entryKeyFor(e)] ?? null;
    if (!e.entryId) { e.unresolved = "no spellcasting entry for WG casting source " + JSON.stringify(e.castingSource ?? null); ctx.unresolved.push({ owner: `spell: ${e.name}`, flag: null, reason: e.unresolved }); }
  }
  const customLook = customLookups(exp, matched);
  for (const e of matched) if (e.custom) e.customLook = customLook;
  // Build every item's data now; homebrew world items are only described here and created on apply.
  for (const e of matched) {
    if (e.coveredBy) continue;
    if (e.via === "ambiguous") { e.unresolved = `several compendium items share this name: ${e.candidates.join(", ")}`; ctx.unresolved.push({ owner: `: ${e.name}`, flag: null, reason: e.unresolved }); continue; }
    if (e.unresolved) continue;
    if (e.kind === "formula") { if (!e.match) e.unresolved = "no compendium formula match; add it on PF2e's crafting tab"; continue; }
    // Standard WG content that has no exact or evidence-backed canonical
    // target is never guessed into a world item. WG custom inventory items
    // are handled separately by custom-items.js; everything else remains
    // visible as unresolved for explicit review.
    if (e.kind === "lore" && !e.match) {
      e.data = { name: e.name, type: "lore", system: {}, flags: { [MODULE_ID]: { kind: "lore", wgVariable: e.variable ?? null } } };
      continue;
    }
    if (!e.match && !e.custom) {
      e.unresolved = `no unambiguous PF2e compendium match; left unresolved (no homebrew copy created)${catalogInfo.status === "loaded" ? "" : `; ${CATALOG_NOT_LOADED}`}`;
      ctx.unresolved.push({ owner: `${e.kind}: ${e.name}`, flag: null, reason: e.unresolved });
      continue;
    }
    const n0 = notes.length;
    try { e.data = await itemDataFor(e, null, ctx, notes); e.notes = notes.slice(n0); }
    catch (err) { e.error = err.message; problems.push(`${e.kind}: ${e.name} (${err.message})`); }
  }
  // Feats a custom item gives (WG giveAbilityBlock): record the item on the feat, since PF2e cannot link them by rule.
  for (const e of matched) for (const o of e.customReport?.ops ?? []) {
    if (o.type !== "giveAbilityBlock" || o.status !== "covered") continue;
    const feat = matched.find((x) => x.kind === "feat" && x.wgContentId === o.raw?.data?.abilityBlockId && x.data);
    if (feat) feat.data.flags[MODULE_ID] = { ...feat.data.flags[MODULE_ID], givenByCustomItem: { wgItemId: e.wgContentId, name: e.name } };
  }
  const warnings = [...catalogInfo.warnings, ...(plan.bookWarnings ?? []), ...(downtimeWarning ? [downtimeWarning] : []), ...spellSlotWarnings(exp, matched), ...assignContainers(matched, () => foundry.utils.randomID())];
  const diff = diffPlan(plan, summarizeActor(actor));
  const homebrew = matched.filter((e) => !e.match && !e.custom && e.data);
  const coverage = auditImportCoverage(exp, { ...plan, entries: matched }, { applied: false, grantedSlugs: grantedSlugsOf(actor), choiceUsed: ctx.used, slug: sluggify });
  return { coverage, catalog: { status: catalogInfo.status, header: catalogInfo.header }, matchCatalog: normalizeMatchCatalog(catalogInfo.catalog), exp, plan, host, index, ctx, matched, misses, notes, problems, warnings, actor, entryData, diff, homebrew, valid: problems.length === 0 };
}

function customReports(matched) {
  return matched.filter((e) => e.custom && e.customReport).map((e) => ({ ...e.customReport, outcome: e.outcome ?? null }));
}

/** Lookups for custom-item translation, from this import's own plan and Foundry's PF2e config. */
export function customLookups(exp, matched, cfg = globalThis.CONFIG?.PF2E) {
  const ct = exp?.content ?? {};
  const traits = new Map((ct.all_traits ?? []).map((t) => [t.id, t.name]));
  const sources = new Map((ct.all_sources ?? []).map((s) => [s.id, s.name]));
  const uuidOf = (kinds, id) => matched.find((x) => kinds.includes(x.kind) && x.wgContentId === id && x.match)?.match?.uuid ?? null;
  const traitTable = { weapon: cfg?.weaponTraits, armor: cfg?.armorTraits, shield: cfg?.shieldTraits, equipment: cfg?.equipmentTraits };
  const iwrTable = { Resistance: cfg?.resistanceTypes, Weakness: cfg?.weaknessTypes, Immunity: cfg?.immunityTypes };
  return {
    traitName: (id) => traits.get(id) ?? null,
    sourceName: (id) => sources.get(id) ?? null,
    validTrait: (type, s) => (traitTable[type] ? s in traitTable[type] : true),
    validDamageType: (key, s) => (iwrTable[key] ? s in iwrTable[key] : true),
    abilityUuid: (type, id) => (String(type).toLowerCase() === "feat" ? uuidOf(["feat"], id) : null),
    linkUuid: (kind, id) => (kind === "feat" ? uuidOf(["feat"], id) : kind === "spell" ? uuidOf(["spell"], id) : null),
    spellCovered: (id, type) => {
      const t = String(type ?? "").toUpperCase();
      if (t === "INNATE" && (ct.innate_spells ?? []).some((s) => (s.spell_id ?? s.spell?.id) === id)) return "innate spell in content.innate_spells; imported on the innate spellcasting entry";
      if (t === "FOCUS" && (ct.focus_spells ?? []).some((s) => s.id === id)) return "focus spell in content.focus_spells; imported with the focus spells";
      if (t === "NORMAL" && (ct.spells?.all ?? []).some((s) => s.id === id)) return "spell in content.spells; imported on its spellcasting entry";
      return null;
    },
    languagesCovered: (ct.languages ?? []).length > 0,
    loreSlugs: new Set(matched.filter((e) => e.kind === "lore" && e.slug).map((e) => e.slug)),
  };
}

function grantedSlugsOf(actor) {
  return new Set([...(actor?.items ?? [])].filter((i) => i.flags?.pf2e?.grantedBy?.id || typeof i.system?.location === "string").map((i) => i.system?.slug || sluggify(i.name)));
}

export function coverageHtml(ledger) {
  const c = ledger.counts;
  const list = (status) => ledger.rows.filter((r) => r.status === status);
  // Keep the path as ordinary text. Foundry's chat/review HTML sanitizer can
  // drop the contents of inline <code> elements, leaving blank list items.
  const ul = (rows) => `<ul>${rows.map((r) => `<li>${esc(r.path)}: ${esc(r.reason)}</li>`).join("")}</ul>`;
  return `<h4>Coverage ledger</h4><p>${esc(ledger.classSupport)}</p>`
    + `<p>${c.mapped} mapped, ${c.included} included, ${c.unresolved} unresolved, ${c["leftover-preserved"]} leftover-preserved, ${c.dropped} dropped (${ledger.rows.length} source paths).</p>`
    + (c.unresolved ? `<details class="wgi-cov-unresolved"><summary>Unresolved (${c.unresolved})</summary>${ul(list("unresolved"))}</details>` : "")
    + (c.dropped ? `<details class="wgi-cov-dropped"><summary>Dropped (${c.dropped})</summary>${ul(list("dropped"))}</details>` : "")
    + (c["leftover-preserved"] ? `<details><summary>Leftover-preserved (${c["leftover-preserved"]}, stored in flags.${MODULE_ID}.wgLeftovers)</summary>${ul(list("leftover-preserved"))}</details>` : "");
}
export function downtimeReviewHtml(p) {
  const rows = (p.matched ?? []).filter((e) => e.kind === "downtime-activity");
  if (!rows.length) return "";
  const line = (e) => {
    if (e.unresolved) return `${e.name}: ${e.unresolved}`;
    if (e.match) return `${e.name} -> ${e.match.uuid}`;
    return e.name;
  };
  return `<p>Downtime activities (${rows.length}):</p><ul>${rows.map((e) => `<li>${esc(line(e))}</li>`).join("")}</ul>`;
}

export function compendiumReviewHtml(entries = []) {
  const rows = (entries ?? []).filter((entry) => entry.match?.uuid && !["downtime-activity", "formula"].includes(entry.kind));
  if (!rows.length) return "";
  const byKind = new Map();
  for (const entry of rows) {
    const list = byKind.get(entry.kind) ?? [];
    list.push(entry);
    byKind.set(entry.kind, list);
  }
  const groups = [...byKind].map(([kind, list]) => {
    const items = list.map((entry) => {
      const uuid = esc(entry.match.uuid);
      const label = esc(entry.name);
      const target = esc(entry.match.name ?? entry.name);
      return `<li><span class="wgi-match-kind">${esc(kind)}</span> ${label} &rarr; <a class="content-link" data-uuid="${uuid}" data-id="${uuid}" data-type="Item"><i class="fas fa-book-open"></i> ${target}</a></li>`;
    }).join("");
    return `<details><summary>${esc(kind)} (${list.length})</summary><ul>${items}</ul></details>`;
  }).join("");
  return `<section class="wgi-compendium-matches"><h4>Compendium matches</h4>${groups}</section>`;
}

export function reviewHtml(p) {
  const li = (xs) => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "<p>none</p>");
  return `${diffHtml(p.plan, p.diff, p.misses)}`
    + compendiumReviewHtml(p.matched)
    + downtimeReviewHtml(p)
    + (p.homebrew.length ? `<p>World homebrew items to create or reuse (folder "${esc(HOMEBREW_FOLDER)}"):</p>${li(p.homebrew.map((e) => `${e.kind}: ${e.name}`))}` : "")
    + (p.notes.length ? `<p>Choices:</p>${li(p.notes)}` : "")
    + (p.ctx.unresolved.length ? `<p><strong>Unresolved (PF2e will ask you; nothing is guessed):</strong></p>${li(p.ctx.unresolved.map((u) => `${u.owner}${u.flag ? ` [${u.flag}]` : ""}: ${u.reason}`))}` : "")
    + (p.warnings?.length ? `<p><strong>Warnings:</strong></p>${li(p.warnings)}` : "")
    + (p.problems.length ? `<p><strong>Plan problems (import blocked):</strong></p>${li(p.problems)}` : "")
    + formulasHtml(p.matched, p.plan)
    + customItemsHtml(customReports(p.matched))
    + coverageHtml(p.coverage);
}

/** Phase 2. Called by importCharacter after confirmation. */
async function applyImport(p, { onStep, parity, failAfter }) {
  const { plan, host, matched, misses, notes, entryData, exp } = p;
  const step = onStep;
  let actor = p.actor ? game.actors.get(p.actor.id) : null;
  const existing = !!actor;
  const snapshot = existing ? actor.toObject() : null;
  const runtime = captureRuntimeState(actor);
  const createdWorld = [];
  let createdFolder = null;
  let createdActor = null;
  let createdCount = 0;
  const bump = (n) => { createdCount += n; if (failAfter != null && createdCount >= failAfter) throw new InjectedFailure(`injected failure after ${createdCount} created items`); };
  // Filled once the actor exists. Managed ids are replaced on purpose before a keepId create,
  // so a collision does not leave the old item beside a new copy.
  let old = new Set();
  const createItems = async (docs, opts = {}) => {
    if (!docs.length) return [];
    let removed = [];
    if (opts.keepId) {
      const onActor = new Set([...actor.items].map((i) => i.id));
      const replacing = [...new Set(docs.map((d) => d?._id).filter((id) => id && onActor.has(id) && old.has(id)))];
      // Snapshot before the delete. A failed create puts these back with keepId; the ids are free again.
      removed = replacing.map((id) => actor.items.get(id).toObject());
      if (replacing.length) {
        await actor.deleteEmbeddedDocuments("Item", replacing, { render: false });
        for (const id of replacing) old.delete(id);
      }
      retargetPlannedIds(matched, retargetTakenIds(docs, [...actor.items].map((i) => i.id), () => foundry.utils.randomID()));
    }
    try {
      if (failAfter == null) { const out = await actor.createEmbeddedDocuments("Item", docs, { render: false, ...opts }); bump(0); return out; }
      const out = [];
      for (const d of docs) { out.push(...await actor.createEmbeddedDocuments("Item", [d], { render: false, ...opts })); bump(1); }
      return out;
    } catch (err) {
      if (removed.length) {
        const blocking = removed.map((d) => d._id).filter((id) => actor.items.has(id));
        if (blocking.length) await actor.deleteEmbeddedDocuments("Item", blocking, { render: false });
        await actor.createEmbeddedDocuments("Item", removed, { keepId: true, render: false });
        for (const d of removed) old.add(d._id);
      }
      throw err;
    }
  };
  const stopPrompts = watchPrompts(p.ctx, notes);
  // Re-import creates replacements before removing the old managed items (so a failure can roll
  // back), and PF2e warns "X may only be taken once" for each feat in that window. Those warnings
  // are about the old copy that is deleted below, so hide only those, only during this import.
  const replacedTree = existing ? managedTree(actor.items) : new Set();
  const replacedNames = new Set(actor ? actor.items.filter((i) => replacedTree.has(i.id)).map((i) => i.name) : []);
  const restoreWarnings = existing ? suppressWarnings(globalThis.ui?.notifications, takenOnceFilter(globalThis.game?.i18n, replacedNames, actor.name)) : () => {};
  try {
    // Homebrew world items: only now that the plan is confirmed.
    if (p.homebrew.length) {
      let folder = game.folders.find((f) => f.type === "Item" && f.name === HOMEBREW_FOLDER);
      if (!folder) { folder = await Folder.create({ name: HOMEBREW_FOLDER, type: "Item" }); createdFolder = folder; }
      for (const e of p.homebrew) {
        const type = e.packType === "equipment" ? "equipment" : e.packType;
        let world = game.items.find((i) => {
          const id = i.getFlag(MODULE_ID, "wgContentId");
          if (e.wgContentId != null) return id === e.wgContentId;
          return id == null && i.getFlag(MODULE_ID, "homebrew") === true && i.type === type && i.name === e.name;
        });
        if (!world) { world = await Item.create(homebrewItemData(e, folder.id)); createdWorld.push(world); }
      }
    }
    if (!actor) {
      actor = createdActor = await Actor.create({ name: plan.name, type: "character", ownership: { default: 0, [game.user.id]: 3 }, flags: { [MODULE_ID]: { wgId: plan.wgId, host } } });
    }
    // Fresh imports plan with a null actor; grant-child prompts (Fire Gate impulses, #52) need it.
    p.ctx.actor = actor;
    // Old managed items stay until every replacement exists, except ids recreated with keepId.
    old = existing ? managedTree(actor.items) : new Set();
    step("actor");
    const remotePortrait = resolveImageUrl(plan.imageUrl, host);
    if (remotePortrait && !imageUrlFoundryAccepts(remotePortrait)) {
      plan.localImage = await localizePortrait(plan.wgId, remotePortrait);
      if (!plan.localImage) notes.push("Portrait URL has no image extension and could not be saved into Data/wg-avatars, so the default image is used.");
    }
    await actor.update(forcedFields(plan, host, actor, existing));
    step("forced");
    // Create inventory before class features so PF2e ChoiceSets can see owned ikon items.
    // Deity is after class: see APPLY_KIND_ORDER (#143).
    for (const kind of APPLY_KIND_ORDER) {
      if (kind === "spell" && entryData.length) {
        await createItems(entryData, { keepId: true });
      }
      // Items with GrantItem rules go first so their grants exist before the rest are checked
      // (e.g. Web Weaver grants Specialty Crafting, which WG also lists as a feat).
      const grants = (e) => (e.data.system?.rules ?? []).some((r) => r?.key === "GrantItem");
      reconcileRuntimeGrants(matched, explicitGrants(actor.items, old), p.ctx.unresolved, p.matchCatalog, p.ctx.resolvedChoices);
      const todo = dependencyOrder(matched.filter((x) => x.kind === kind && x.data && !x.coveredBy));
      for (const pass of [todo.filter(grants), todo.filter((e) => !grants(e))]) {
        const batch = [];
        const batchEntries = [];
        const flush = async () => {
          if (!batch.length) return;
          step(`build ${kind} ${batch.length}`);
          const docs = batch.splice(0);
          const entries = batchEntries.splice(0);
          const made = await createItems(docs, kind === "equipment" ? { keepId: true } : {});
          made.forEach((doc, i) => { if (entries[i]) entries[i].itemId = doc.id; });
          reconcileRuntimeGrants(matched, explicitGrants(actor.items, old), p.ctx.unresolved, p.matchCatalog, p.ctx.resolvedChoices);
        };
        for (const e of pass) {
          // Dedupe only against items PF2e explicitly granted from something
          // this run created. This uses source UUIDs or exact slugs only.
          const granted = explicitGrants(actor.items, old);
          const g = kind === "equipment" ? null : granted.find(({ item }) => sameThing(e, item)) ?? exactSlugGrant(e, granted);
          if (g) {
            e.outcome = "granted"; e.grantedBy = g.parent.name; e.itemId = g.item.id;
            delete e.unresolved;
            for (const n of e.notes ?? []) { const j = notes.indexOf(n); if (j >= 0) notes.splice(j, 1); }
            const k = misses.findIndex((m) => m === `${e.kind}: ${e.name}`); if (k >= 0) misses.splice(k, 1);
            if (kind === "spell" && e.entryId && g.item.system.location?.value !== e.entryId) await g.item.update({ "system.location.value": e.entryId });
            const hints = p.ctx.specific(e.name);
            const selections = [
              ...Object.values(g.item._source?.flags?.pf2e?.rulesSelections ?? g.item.flags?.pf2e?.rulesSelections ?? {}),
              ...(g.item._source?.system?.rules ?? g.item.system?.rules ?? []).filter((r) => r?.key === "ChoiceSet" && r.selection != null).map((r) => r.selection),
            ];
            const selectionNames = selections.map((value) => p.ctx.uuidName.get(value) ?? value);
            if (grantFixedChoice(hints, selectionNames, g.item.name)) {
              p.ctx.unresolved.push({ owner: g.item.name, flag: null, reason: `WG answer ${hints.join(", ")} differs from PF2e's grant via ${g.parent.name}; kept PF2e's rule` });
              for (const key of p.ctx.hints.keys?.get(sluggify(e.name)) ?? []) p.ctx.conflicts.set(key, `WG answer ${hints.join(", ")} for ${e.name}; PF2e's ${g.parent.name} grant fixes it (${selections.map(String).join(", ")}); kept PF2e's rule`);
            }
            continue;
          }
          if (kind === "downtime-activity") {
            const keep = existingDowntimeKeep(actor.items, e, old);
            if (keep) { e.outcome = "kept existing"; e.itemId = keep.id; continue; }
          }
          // Custom items: preserve the existing actor item and its manual edits.
          if (e.custom && existing) {
            const keep = actor.items.find((i) => old.has(i.id) && i.flags?.[MODULE_ID]?.customItem && (e.wgInvId ? i.flags[MODULE_ID].wgInvId === e.wgInvId : i.flags[MODULE_ID].wgItemId === e.wgContentId));
            if (keep) { old.delete(keep.id); e.outcome = "kept existing"; e.itemId = keep.id; continue; }
          }
          e.outcome = e.match ? "created" : "created (custom)";
          if (dependsOnActor(e) && batch.length) await flush();
          batch.push(foundry.utils.deepClone(e.data));
          batchEntries.push(e);
          if (dependsOnActor(e)) await flush();
        }
        await flush();
      }
      step(`created ${kind}`);
    }
    // Prepared casters: fill each entry's slots with the spells WG prepared in them.
    const prepared = preparedSlotUpdates(matched, runtime?.spellcasting);
    if (prepared.length) await actor.updateEmbeddedDocuments("Item", prepared, { render: false });
    await restoreSpellcastingState(actor, runtime?.spellcasting);
    step("prepared slots");
    // Formulas: one write of the merged, UUID-deduped list. diff:false so the array is replaced as sent.
    const formulaEntries = matched.filter((e) => e.kind === "formula" && e.match);
    if (formulaEntries.length) {
      const merged = mergeFormulas(actor._source.system?.crafting?.formulas ?? [], formulaEntries.map((e) => e.match.uuid));
      await actor.update({ "system.crafting.formulas": merged }, { diff: false, render: false });
      for (const e of formulaEntries) e.outcome = "created";
    }
    step("formulas");
    // Leftovers (coverage status leftover-preserved) are kept verbatim on the actor.
    // Use Document flag APIs when available. The -= embedded-key update form
    // is deprecated in newer Foundry versions and will be removed in v16.
    const leftovers = leftoverValues(exp, p.coverage);
    if (typeof actor.unsetFlag === "function") await actor.unsetFlag(MODULE_ID, "wgLeftovers");
    else await actor.update({ [`flags.${MODULE_ID}.-=wgLeftovers`]: null });
    if (typeof actor.setFlag === "function") await actor.setFlag(MODULE_ID, "wgLeftovers", leftovers);
    else await actor.update({ [`flags.${MODULE_ID}.wgLeftovers`]: leftovers });
    const selections = exp?.character?.operation_data?.selections;
    if (selections && typeof selections === "object" && !Array.isArray(selections)) {
      if (typeof actor.setFlag === "function") await actor.setFlag(MODULE_ID, "wgSelections", selections);
      else await actor.update({ [`flags.${MODULE_ID}.wgSelections`]: selections });
    }
    // Replacements exist: now remove the previous module-managed items.
    const stale = [...old].filter((id) => actor.items.has(id));
    if (stale.length) await actor.deleteEmbeddedDocuments("Item", stale);
    step("old removed");
    // Old racket options must be gone before validating the new WG selection.
    if (await reconcileClassKeyAbility(actor, plan.keyAbility)) {
      for (const answer of selectedKeyAttributeAnswers(exp)) {
        if (answer.attribute === "ATTRIBUTE_" + plan.keyAbility.toUpperCase()) p.ctx.keyAbilityUsed.add(answer.key);
      }
    }
    // Deity (Cleric) is granted by the class, after the standalone deity item, so
    // prefill never ran on it and the {not:"deity"} prompt never opened (#143).
    if (await reconcileDeitySelection(actor, p.ctx.beliefs, p.ctx.index)) {
      const row = deityIndexChoice(p.ctx.index, p.ctx.beliefs);
      const hit = deityItemOnActor(actor, p.ctx.beliefs);
      const label = hit?.name ?? row?.name ?? p.ctx.beliefs;
      notes.push(`choice Deity (Cleric): ${label} (reconciled from WG deity)`);
    }

    if (plan.maxHp != null) {
      // HP adjustment (PLAN 7.2): WG's max HP wins; a flagged effect carries the difference.
      const computed = actor.system.attributes.hp.max;
      const delta = plan.maxHp - computed;
      if (delta !== 0) {
        await actor.createEmbeddedDocuments("Item", [hpEffect(plan.maxHp, computed, delta)], { render: false });
        notes.push(`HP: PF2e computed ${computed}, WG ${plan.maxHp}; adjustment ${delta > 0 ? "+" : ""}${delta}`);
      }
      const hpValue = preservedCurrentHp(runtime, plan.maxHp, existing);
      const hpPatch = {};
      if (hpValue != null) hpPatch["system.attributes.hp.value"] = hpValue;
      if (existing && runtime?.tempHp != null) hpPatch["system.attributes.hp.temp"] = runtime.tempHp;
      if (Object.keys(hpPatch).length) {
        // Do this after the HP adjustment effect is embedded. PF2e prepares the
        // actor again when that effect is created, and a fresh actor otherwise
        // retains the system default current HP (the source of low fresh-import HP).
        // Use Foundry's normal nested update here. A forced full-diff update can
        // leave a freshly prepared actor with its system-derived current HP
        // instead of the WG value, while also making this write more sensitive
        // to prepared-system changes.
        await actor.update(hpPatch, { render: false });
      }
    }
    // Focus resources are independent of HP. Some valid WG exports omit
    // content.max_hp, but their focus spells still require initializing the
    // PF2e pool (for example a level-1 Champion at 1/1).
    const focusPatch = focusResourcePatch(plan, runtime, existing);
    if (focusPatch) await actor.update(focusPatch, { render: false });
    step("choices");
    await waitForOpenChoicePrompts();
  } catch (err) {
    stopPrompts();
    closeChoicePrompts();
    const rb = await rollback({ actor, snapshot, createdActor, createdWorld, createdFolder });
    err.rollback = rb;
    throw err;
  } finally { stopPrompts(); restoreWarnings(); }
  const parityResult = parity ? parityCheck(plan, summarizeActor(actor)) : null;
  p.coverage = auditImportCoverage(exp, { ...plan, entries: matched }, { applied: true, grantedSlugs: grantedSlugsOf(actor), choiceUsed: p.ctx.used, keyAbilityUsed: p.ctx.keyAbilityUsed, choiceConflicts: p.ctx.conflicts, slug: sluggify });
  return { actor, parity: parityResult, existing };
}

function hpEffect(wgMaxHp, computed, delta) {
  return {
    name: "Wanderer's Guide HP Adjustment",
    type: "effect",
    img: "icons/svg/regen.svg",
    system: {
      description: { value: `<p>Wanderer's Guide max HP is ${wgMaxHp}; PF2e computed ${computed}. This effect adds ${delta} so they match. Re-import recalculates it. Source: WG export content.max_hp.</p>` },
      rules: [{ key: "FlatModifier", selector: "hp", value: delta, label: "Wanderer's Guide HP adjustment" }],
      duration: { value: -1, unit: "unlimited", expiry: null, sustained: false },
      tokenIcon: { show: false },
    },
    flags: { [MODULE_ID]: { kind: "hp-adjust", wgContentId: null, computed, wgMaxHp, sourcePath: "content.max_hp" } },
  };
}

const TAKEN_ONCE_KEY = "PF2E.Item.Feat.Warning.TakenMoreThanOnce";
const TAKEN_ONCE_FALLBACK = "{item} may only be taken once, but {actor} has selected it an additional time.";

/**
 * Predicate for PF2e's "{item} may only be taken once" warning about one of `names` on `actorName`.
 * Built from PF2e's localized template so other languages work; any other message returns false.
 */
export function takenOnceFilter(i18n, names, actorName) {
  if (!names?.size) return () => false;
  const raw = i18n?.has?.(TAKEN_ONCE_KEY) ? i18n.localize(TAKEN_ONCE_KEY) : TAKEN_ONCE_FALLBACK;
  const template = typeof raw === "string" && raw.includes("{item}") ? raw : TAKEN_ONCE_FALLBACK;
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp("^" + template.split(/(\{item\}|\{actor\})/).map((part) => part === "{item}" ? "(.+?)" : part === "{actor}" ? esc(String(actorName ?? "")) : esc(part)).join("") + "$");
  return (message) => {
    const m = pattern.exec(String(message ?? "").trim());
    return !!m && names.has(m[1]);
  };
}

/** Wrap notifications.warn so messages matching `drop` are skipped. Returns a restore function. */
export function suppressWarnings(notifications, drop) {
  if (!notifications || typeof notifications.warn !== "function") return () => {};
  const original = notifications.warn;
  const hadOwn = Object.prototype.hasOwnProperty.call(notifications, "warn");
  notifications.warn = function (message, ...rest) {
    if (drop(message)) return null;
    return original.call(this, message, ...rest);
  };
  return () => { if (hadOwn) notifications.warn = original; else delete notifications.warn; };
}

function closeChoicePrompts() {
  for (const app of foundry.applications?.instances?.values?.() ?? []) if (Array.isArray(app.choices) && typeof app.close === "function") app.close();
}

/** Undo a failed apply. Restores the snapshot in place (no item create workflow, so no PF2e prompts or re-grants). */
async function rollback({ actor, snapshot, createdActor, createdWorld, createdFolder }) {
  const out = { restored: false, backup: null, removedWorld: 0 };
  try {
    if (createdActor) { await createdActor.delete(); out.restored = true; }
    else if (actor && snapshot) {
      await actor.update({ name: snapshot.name, img: snapshot.img, prototypeToken: snapshot.prototypeToken, system: snapshot.system, items: snapshot.items, effects: snapshot.effects, flags: snapshot.flags }, { diff: false, recursive: false, render: false });
      const want = new Set(snapshot.items.map((i) => i._id));
      out.restored = actor.items.size === want.size && actor.items.every((i) => want.has(i.id));
      if (!out.restored) throw new Error("restored item set differs from snapshot");
    }
  } catch (e) {
    console.error(`${MODULE_ID} | restore after a failed import also failed`, e);
    // Keep a recoverable copy rather than lose the pre-import state.
    try {
      const data = foundry.utils.deepClone(snapshot);
      delete data._id;
      data.name = `${snapshot.name} (WG backup)`;
      data.flags = { ...(data.flags ?? {}), [MODULE_ID]: { backupOf: actor?.id ?? null } };
      out.backup = (await Actor.create(data))?.id ?? null;
    } catch (e2) { out.backupError = e2.message; }
    out.restoreError = e.message;
  }
  for (const w of createdWorld) { try { await w.delete(); out.removedWorld++; } catch { /* keep going */ } }
  if (createdFolder && !createdFolder.contents?.length) await createdFolder.delete().catch(() => {});
  return out;
}

/**
 * Import one WG export. `confirm(planResult)` must resolve true before anything is written; returning
 * false cancels with no changes. Without a confirm callback the plan is applied directly.
 */
export async function importCharacter(exp, { host, matchCatalog = null, downtimeCatalog = null, api = null, onStep = () => {}, parity = false, confirm = null, failAfter = null } = {}) {
  const step = (s) => { console.debug(`${MODULE_ID} | ${s}`); onStep(s); };
  const p = await planImport(exp, { host, matchCatalog, downtimeCatalog, api });
  step("plan");
  if (!p.valid) throw new Error(`plan invalid, nothing written: ${p.problems.join("; ")}`);
  if (confirm && !(await confirm(p))) {
    step("cancelled");
    return { cancelled: true, actor: p.actor, misses: p.misses, notes: p.notes, plan: p.plan };
  }
  const { actor, parity: parityResult } = await applyImport(p, { onStep: step, parity, failAfter });
  const { plan, matched, misses, notes } = p;
  let familiar = await upsertFamiliar(plan, actor, host, notes);
  if (familiar && plan.familiar && familiarAbilityMinimum(plan.familiar) > 0) {
    step("familiar abilities");
    ui.notifications?.info?.(`Wanderer's Guide import: add familiar abilities for ${plan.familiar.name}; import finishes when the familiar is complete.`);
    familiar = await waitForFamiliarAbilities(familiar.id, plan.familiar);
    p.ctx.unresolved = p.ctx.unresolved.filter((u) => !String(u.owner ?? "").startsWith("familiar:"));
    notes.push(`Familiar "${plan.familiar.name}" has ${familiarAbilityCount(familiar)} familiar ${familiarAbilityCount(familiar) === 1 ? "ability" : "abilities"}.`);
  }
  // Runtime grants can resolve an entry that was a miss in the preview.
  const covered = new Set(matched.filter((e) => e.coveredBy).map((e) => `${e.kind}: ${e.name}`));
  for (let i = misses.length - 1; i >= 0; i--) if (covered.has(misses[i])) misses.splice(i, 1);
  const duplicateDiagnostics = duplicateItemDiagnostics(actor.items);
  const duplicateHtml = duplicateDiagnostics.length
    ? `<p>Duplicate-name diagnostics:</p><ul>${duplicateDiagnostics.map((d) => `<li>${esc(d.key)}: ${d.expectedGrantPair ? "expected PF2e grant relationship" : "unexpected duplicate; review provenance"}</li>`).join("")}</ul>`
    : "";
  await ChatMessage.create({
    whisper: [game.user.id],
    content: `<h3>WG import: ${esc(plan.name)}</h3><p>${matched.length - misses.length} matched, ${misses.length} created as homebrew or missed.</p>${misses.length ? `<ul>${misses.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}${notes.length ? `<p>Choices:</p><ul>${notes.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}${p.ctx.unresolved.length ? `<p>Unresolved choices:</p><ul>${p.ctx.unresolved.map((u) => `<li>${esc(u.owner)}${u.flag ? ` [${esc(u.flag)}]` : ""}: ${esc(u.reason)}</li>`).join("")}</ul>` : ""}${p.warnings.length ? `<p><strong>Warnings:</strong></p><ul>${p.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}${duplicateHtml}${formulasHtml(matched, plan)}${customItemsHtml(customReports(matched))}${parityResult ? parityHtml(plan.name, parityResult) : ""}${coverageHtml(p.coverage)}`,
  });
  const digest = buildImportDigest(p, { parity: parityResult, duplicates: duplicateDiagnostics });
  await attachImportDigest(actor, digest);
  return { actor, familiar, customItems: customReports(matched), misses, notes, warnings: p.warnings, unresolved: p.ctx.unresolved, coverage: p.coverage, matched: matched.length - misses.length, parity: parityResult, digest };
}

/**
 * Create or update the PF2e familiar actor linked by system.master.id.
 * Familiar abilities stay off the actor until the export lists them. PF2e Specific Familiars
 * is a compendium of specific familiars; ordinary familiars are a system actor type, not that module.
 */
export async function upsertFamiliar(plan, actor, host, notes = []) {
  if (!plan?.familiar || !actor) return null;
  const wgId = `familiar:${plan.wgId}`;
  const ability = plan.keyAbility ?? null;
  const existing = [...(game.actors ?? [])].find((doc) => doc.type === "familiar" && doc.getFlag?.(MODULE_ID, "wgId") === wgId && doc.getFlag?.(MODULE_ID, "host") === host);
  const patch = {
    name: plan.familiar.name,
    folder: actor.folder?.id ?? null,
    "system.master.id": actor.id,
    "system.master.ability": ability,
  };
  const familiar = existing
    ? (await existing.update(patch), existing)
    : await Actor.create({
      name: plan.familiar.name,
      type: "familiar",
      folder: actor.folder?.id ?? null,
      ownership: { default: 0, [game.user.id]: 3 },
      system: { master: { id: actor.id, ability } },
      flags: { [MODULE_ID]: { wgId, host, masterWgId: plan.wgId, kind: "familiar" } },
    });
  const placed = [...(familiar.items ?? [])].filter((item) => item.type === "action").length;
  if (familiarNeedsAbilityBrowser(plan.familiar, placed)) {
    const need = familiarAbilityMinimum(plan.familiar);
    notes.push(`Familiar "${plan.familiar.name}" is linked to ${actor.name}. Wanderer's Guide did not export familiar abilities. The familiar sheet and the familiar-ability browser are open; add ${need} before the import finishes.`);
    try {
      await familiar.sheet?.render?.(true);
      await game.pf2e?.compendiumBrowser?.openActionTab?.({ categories: ["familiar"] });
    } catch (err) {
      console.warn(`${MODULE_ID} | could not open the familiar ability browser`, err);
    }
  } else if (plan.familiar.abilities?.length && !placed) {
    await placeFamiliarAbilities(familiar, plan.familiar.abilities, notes, plan.familiar.name, actor.name);
  }
  return familiar;
}

async function placeFamiliarAbilities(familiar, names, notes, familiarName, masterName) {
  const pack = game.packs?.find?.((entry) => entry.metadata?.id === "familiar-abilities" || entry.collection === "pf2e.familiar-abilities");
  const index = pack ? (pack.indexed ? pack.index : await pack.getIndex()) : [];
  const created = [];
  const missed = [];
  for (const name of names) {
    const hit = uniqueFamiliarAbility(index, name);
    const doc = hit ? await fromUuid(hit.uuid).catch(() => null) : null;
    if (!doc) { missed.push(name); continue; }
    const data = doc.toObject();
    delete data._id;
    created.push(data);
  }
  if (created.length) await familiar.createEmbeddedDocuments("Item", created, { render: false });
  if (created.length) notes.push(`Familiar "${familiarName}" is linked to ${masterName}. Added ${created.map((row) => row.name).join(", ")}.`);
  if (missed.length) notes.push(`Familiar "${familiarName}" is linked to ${masterName}. No single familiar-abilities compendium match for ${missed.join(", ")}.`);
}

const DIGEST_START = "<!-- wgi-import-digest -->";
const DIGEST_END = "<!-- /wgi-import-digest -->";
const DIGEST_CAP = 12;

function digestLine(u) {
  return `${u.owner}${u.flag ? ` [${u.flag}]` : ""}: ${u.reason}`;
}

/** Four buckets for the actor note: clean results, things to verify, follow-up work, and open gaps. */
export function buildImportDigest(p, { parity = null, duplicates = [] } = {}) {
  const perfect = [];
  const check = [];
  const todo = [];
  const unresolved = [];
  const entries = p.matched ?? [];
  const applied = entries.filter((e) => e.match && !e.unresolved && !e.error && e.kind !== "formula");
  if (applied.length) perfect.push(`${applied.length} compendium entries applied.`);
  const choices = (p.notes ?? []).filter((n) => /^choice /.test(n));
  if (choices.length) perfect.push(`${choices.length} choices filled from Wanderer's Guide.`);
  for (const e of entries.filter((e) => e.coveredBy)) perfect.push(`${e.name} is included in ${e.coveredBy}.`);
  const formulas = entries.filter((e) => e.kind === "formula" && e.match);
  if (formulas.length) perfect.push(`${formulas.length} formulas added to the crafting list.`);
  for (const r of customReports(entries)) {
    const rough = (r.notes?.length ?? 0) > 0 || (r.traits?.unresolved?.length ?? 0) > 0 || (r.ops ?? []).some((o) => o.status && o.status !== "covered");
    if (rough) check.push(`Custom item ${r.name} needs a look at its rules.`);
    else perfect.push(`Custom item ${r.name} imported.`);
  }

  for (const n of p.notes ?? []) if (/^HP:/.test(n)) check.push(n);
  for (const w of p.warnings ?? []) check.push(w);
  for (const d of duplicates) if (!d.expectedGrantPair) check.push(`Unexpected duplicate: ${d.key}.`);
  if (parity && !parity.ok) {
    for (const r of parity.failed ?? []) check.push(`Parity ${r.check}: Wanderer's Guide has ${formatDigestValue(r.wg)}; Foundry has ${formatDigestValue(r.foundry)}.`);
  }
  const leftovers = (p.coverage?.rows ?? []).filter((r) => r.status === "leftover-preserved");
  if (leftovers.length) check.push(`${leftovers.length} source values were stored on the actor and not applied as rules.`);

  for (const e of entries) if (e.kind === "formula" && !e.match) todo.push(`Add the formula ${e.name} on the crafting tab.`);
  const asks = (p.ctx?.unresolved ?? []).filter((u) => /will ask|no options|left unresolved|no explicit|before the import finishes/i.test(u.reason ?? ""));
  if (asks.length) todo.push(`Finish ${asks.length} choice${asks.length === 1 ? "" : "s"} that Wanderer's Guide did not answer.`);

  const seen = new Set();
  for (const u of p.ctx?.unresolved ?? []) {
    const line = digestLine(u);
    if (seen.has(line)) continue;
    seen.add(line);
    unresolved.push(line);
  }
  for (const e of entries) {
    if (!e.unresolved || e.kind === "formula") continue;
    const line = `${e.kind}: ${e.name}: ${e.unresolved}`;
    if (seen.has(line)) continue;
    seen.add(line);
    unresolved.push(line);
  }
  const dropped = (p.coverage?.rows ?? []).filter((r) => r.status === "dropped");
  if (dropped.length) unresolved.push(`${dropped.length} source paths were dropped and not imported.`);

  const fill = (list, empty) => (list.length ? list : [empty]);
  return {
    perfect: fill(perfect, "Nothing applied cleanly."),
    check: fill(check, "Nothing flagged for review."),
    todo: fill(todo, "No follow-up actions."),
    unresolved: fill(unresolved, "Nothing left unresolved."),
  };
}

function formatDigestValue(v) {
  if (v == null || typeof v === "number" || typeof v === "string") return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

export function digestHtml(digest) {
  const section = (title, items) => {
    const shown = items.slice(0, DIGEST_CAP);
    const more = items.length - shown.length;
    return `<h3>${esc(title)}</h3><ul>${shown.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>${more > 0 ? `<p>And ${more} more.</p>` : ""}`;
  };
  return `<h2>Wanderer's Guide import</h2>${section("Went perfectly", digest.perfect)}${section("Check these", digest.check)}${section("Still to do", digest.todo)}${section("Unresolved", digest.unresolved)}`;
}

/** Keep any biography the player already wrote; replace only this import's block. */
export function mergeDigestNotes(existing, html) {
  const block = `${DIGEST_START}${html}${DIGEST_END}`;
  const text = typeof existing === "string" ? existing : String(existing?.value ?? "");
  const re = new RegExp(`${DIGEST_START}[\\s\\S]*?${DIGEST_END}`);
  if (re.test(text)) return text.replace(re, block);
  const trimmed = text.trim();
  return trimmed ? `${trimmed}\n${block}` : block;
}

async function attachImportDigest(actor, digest) {
  if (!actor) return;
  const html = digestHtml(digest);
  const current = actor.system?.details?.biography?.campaignNotes ?? "";
  const next = mergeDigestNotes(current, html);
  const patch = { "system.details.biography.campaignNotes": next };
  await actor.update(patch);
  const stored = { ...digest, at: new Date().toISOString() };
  if (typeof actor.setFlag === "function") await actor.setFlag(MODULE_ID, "importDigest", stored);
  else await actor.update({ [`flags.${MODULE_ID}.importDigest`]: stored });
}
