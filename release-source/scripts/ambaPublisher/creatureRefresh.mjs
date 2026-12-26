// Explicit typed-stat refresh only. Native compendium and PF2 Import Actors
// have a different ownership model and must not be partially replaced here.
const SCOPE = "amba-bridge";
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const raw = (doc) => typeof doc?.toObject === "function" ? doc.toObject() : doc;
const get = (object, path) => path.split(".").reduce((value, key) => value?.[key], object);
const rows = (collection) => Array.from(collection?.contents ?? collection ?? []);
const fieldPaths = [
  "system.details.level.value", "system.attributes.ac.value", "system.attributes.hp.max",
  "system.attributes.speed.value", "system.attributes.speed.otherSpeeds", "system.perception.mod",
  ...["fortitude", "reflex", "will"].map((k) => "system.saves." + k + ".value"),
  ...["str", "dex", "con", "int", "wis", "cha"].map((k) => "system.abilities." + k + ".mod"),
];

function fields(payload) {
  const keys = [...fieldPaths, ...Object.keys(payload?.system?.skills ?? {}).map((k) => "system.skills." + k + ".base")];
  return Object.fromEntries(keys.filter((path) => get(payload, path) !== undefined).map((path) => [path, clone(get(payload, path))]));
}

function strikeShape(item) {
  return {
    name: item.name, type: item.type,
    bonus: get(item, "system.bonus.value"),
    damage: clone(get(item, "system.damageRolls")),
    traits: clone(get(item, "system.traits.value")),
  };
}

export function tagTypedStrikes(items) {
  const names = new Map();
  return (items ?? []).map((item) => {
    const name = String(item.name ?? "").trim().toLowerCase();
    const count = names.get(name) ?? 0;
    names.set(name, count + 1);
    const key = "typed-strike:" + name + ":" + count;
    return { ...item, flags: { ...(item.flags ?? {}), [SCOPE]: { ...(item.flags?.[SCOPE] ?? {}), mechanicsKey: key } } };
  });
}

/** Store only explicitly imported fields and owned Strike projections, not entire Actor state. */
export function typedMechanicsBaseline(actor, payload) {
  const live = raw(actor);
  const selected = fields(payload);
  const values = Object.fromEntries(Object.keys(selected).map((path) => [path, clone(get(live, path))]));
  const strikes = Object.fromEntries(rows(actor.items).filter((item) => item.flags?.[SCOPE]?.mechanicsKey?.startsWith("typed-strike:"))
    .map((item) => [item.flags[SCOPE].mechanicsKey, strikeShape(raw(item))]));
  return { version: 1, values, strikes };
}

export function actorInStartedCombat(game, actorId) {
  return rows(game?.combats).some((combat) => (combat.started === true || Number(combat.round) > 0) &&
    rows(combat.combatants).some((combatant) => (combatant.actorId ?? combatant.actor?.id) === actorId));
}

/** Three-way merge: source-owned changes are reviewable; GM modifications block rather than disappear. */
export function planTypedCreatureRefresh(actor, payload) {
  const previous = actor?.flags?.[SCOPE]?.typedMechanics;
  if (previous?.version !== 1 || !payload?.system || actor.type && actor.type !== "npc") {
    return { ok: false, reason: "No verified typed-mechanics ownership baseline; review the Actor manually." };
  }
  const current = raw(actor);
  const incoming = fields(payload);
  const changes = {};
  const before = {};
  const conflicts = [];
  for (const [path, value] of Object.entries(previous.values ?? {})) {
    if (!Object.hasOwn(incoming, path)) conflicts.push(path + " removed from source");
    else if (!equal(get(current, path), value) && !equal(get(current, path), incoming[path])) conflicts.push(path + " edited in Foundry");
  }
  for (const [path, value] of Object.entries(incoming)) {
    const old = get(current, path);
    if (equal(old, value)) continue;
    if (!Object.hasOwn(previous.values ?? {}, path)) {
      conflicts.push(path + " was not previously AMBA-owned");
      continue;
    }
    changes[path] = value;
    before[path] = clone(old);
  }
  // Preserve live HP; never reset current HP or temp HP during republish.
  const newMax = incoming["system.attributes.hp.max"];
  if (newMax != null && Number(get(current, "system.attributes.hp.value")) > Number(newMax)) {
    conflicts.push("Current HP exceeds the proposed maximum; adjust HP explicitly before refreshing.");
  }
  const liveItems = rows(actor.items);
  const owned = new Map();
  for (const item of liveItems) {
    const key = item.flags?.[SCOPE]?.mechanicsKey;
    if (!key?.startsWith("typed-strike:")) continue;
    if (owned.has(key)) conflicts.push("Duplicate owned Strike key: " + key);
    owned.set(key, item);
  }
  const next = new Map(tagTypedStrikes(payload.items).map((item) => [item.flags[SCOPE].mechanicsKey, item]));
  const creates = [], updates = [], updateBefore = [];
  for (const [key, baseline] of Object.entries(previous.strikes ?? {})) {
    const item = owned.get(key);
    if (!item) { conflicts.push("Owned Strike missing: " + key); continue; }
    if (!next.has(key)) { conflicts.push("Removed Strike requires manual review: " + item.name); continue; }
    const old = strikeShape(raw(item));
    const target = strikeShape(next.get(key));
    if (!equal(old, baseline) && !equal(old, target)) { conflicts.push("GM-edited Strike: " + item.name); continue; }
    if (equal(old, target)) continue;
    const patch = { _id: item.id };
    const restore = { _id: item.id };
    for (const [name, path] of [["bonus", "system.bonus.value"], ["damage", "system.damageRolls"], ["traits", "system.traits.value"]]) {
      if (equal(old[name], target[name])) continue;
      if (target[name] === undefined || old[name] === undefined) { conflicts.push("Strike field requires manual review: " + item.name + " " + name); continue; }
      patch[path] = target[name]; restore[path] = old[name];
    }
    updates.push(patch); updateBefore.push(restore);
  }
  for (const [key, item] of next) {
    if (Object.hasOwn(previous.strikes ?? {}, key)) continue;
    if (liveItems.some((row) => row.name === item.name && row.type === item.type)) { conflicts.push("Existing unowned or ambiguous Strike: " + item.name); continue; }
    creates.push(item);
  }
  if (conflicts.length) return { ok: false, reason: conflicts.join("; ") };
  return { ok: true, changes, before, creates, updates, updateBefore,
    preview: [
      ...Object.entries(changes).map(([path, value]) => path + ": " + JSON.stringify(before[path]) + " → " + JSON.stringify(value)),
      ...updates.map((row) => "Update Strike " + (liveItems.find((item) => item.id === row._id)?.name ?? row._id) + ": " + JSON.stringify(row)),
      ...creates.map((row) => "Add Strike " + row.name),
    ],
  };
}

/** Roll back attempted changes if any native write fails; caller must report errors. */
export async function applyTypedCreatureRefresh(actor, plan) {
  if (!plan?.ok) throw new Error("Creature refresh is not approved for application");
  if (typeof actor.update !== "function" ||
      plan.updates.length && typeof actor.updateEmbeddedDocuments !== "function" ||
      plan.creates.length && (typeof actor.createEmbeddedDocuments !== "function" || typeof actor.deleteEmbeddedDocuments !== "function")) {
    throw new Error("Actor does not support the required document update APIs");
  }
  let attemptedFields = false, attemptedItems = false;
  const addedKeys = new Set(plan.creates.map((item) => item.flags[SCOPE].mechanicsKey));
  try {
    if (Object.keys(plan.changes).length) { attemptedFields = true; await actor.update(plan.changes); }
    if (plan.updates.length) { attemptedItems = true; await actor.updateEmbeddedDocuments("Item", plan.updates); }
    if (plan.creates.length) await actor.createEmbeddedDocuments("Item", plan.creates);
  } catch (err) {
    try {
      const added = rows(actor.items).filter((item) => addedKeys.has(item.flags?.[SCOPE]?.mechanicsKey)).map((item) => item.id);
      if (added.length) await actor.deleteEmbeddedDocuments("Item", added);
      if (attemptedItems) await actor.updateEmbeddedDocuments("Item", plan.updateBefore);
      if (attemptedFields) await actor.update(plan.before);
    } catch {
      throw new Error("Creature refresh failed and rollback could not be fully verified; review the Actor.");
    }
    throw err;
  }
}

// A reviewed text fingerprint acknowledges manual GM review, not replacement
// of unstructured abilities or notes by the typed-stat refresh.
export async function reviewAndApplyTypedCreatureRefresh(actor, payload, options) {
  const flags = actor?.flags?.[SCOPE] ?? {};
  const previousTextFingerprint = flags.typedMechanics?.sourceTextFingerprint;
  const previousSourceRevision = flags.sourceRevision;
  const previousActorKey = flags.actorKey;
  const sourceTextChanged = previousTextFingerprint !== options.nextTextFingerprint;
  const native = () => Boolean(actor?.flags?.[SCOPE]?.compendiumUuid || raw(actor)?._stats?.compendiumSource);
  if (/source identity changed/.test(options.block ?? "") || (sourceTextChanged && !options.sameCreature)) {
    return { ok: false, reason: "Creature source identity changed or cannot be verified; review the Actor manually." };
  }
  if (native() || options.inCombat?.()) {
    return { ok: false, reason: "Native or started-combat replacement deferred." };
  }
  const plan = planTypedCreatureRefresh(actor, payload);
  if (!plan.ok || typeof options.confirm !== "function") {
    return { ok: false, reason: plan.reason ?? options.block + " Explicit GM approval is required." };
  }
  const sourceText = typeof options.sourceText === "string" ? options.sourceText : "";
  const preview = sourceTextChanged ? [
    ...plan.preview,
    `AMBA stat-block text changed (${previousTextFingerprint ?? "no prior fingerprint"} → ${options.nextTextFingerprint}).`,
    "This refresh updates only managed stats and Strikes. Existing ability text and other unstructured mechanics are not replaced. Manually reconcile them before approving; approval acknowledges your review.",
    sourceText.slice(0, 6000) + (sourceText.length > 6000 ? "\n[Source text truncated; open the AMBA artifact for the complete block.]" : ""),
  ] : plan.preview;
  const approved = await options.confirm({ actorName: actor.name, source: options.source, preview });
  if (approved !== true) return { ok: false, declined: true };
  const latest = planTypedCreatureRefresh(actor, payload);
  const liveFlags = actor?.flags?.[SCOPE] ?? {};
  if (!latest.ok || native() || options.inCombat?.() ||
      liveFlags.sourceRevision !== previousSourceRevision ||
      liveFlags.actorKey !== previousActorKey ||
      liveFlags.typedMechanics?.sourceTextFingerprint !== previousTextFingerprint ||
      JSON.stringify(latest.preview) !== JSON.stringify(plan.preview)) {
    return { ok: false, reason: "Actor changed or entered combat during review. Refresh deferred." };
  }
  await applyTypedCreatureRefresh(actor, latest);
  return { ok: true, baseline: { ...typedMechanicsBaseline(actor, payload), sourceTextFingerprint: options.nextTextFingerprint } };
}
