// GM-only character source for the WGUI Foundry import relay.
// Reads stay the default. A queued Sync apply may write one mapped row at a time.
// This does not modify the existing Wanderer's Guide -> Foundry importer.

export const DEFAULT_RELAY_URL = "http://127.0.0.1:8787";
export const HOSTED_RELAY_URL = "https://wgui.wandersguide.site";

/** Hosted Foundry cannot reach a loopback relay. A saved localhost default follows the page to the HTTPS relay. */
export function relayUrlForWorld(pageOrigin, saved) {
  const value = String(saved ?? "").trim();
  let hosted = false;
  try {
    const url = new URL(pageOrigin);
    hosted = url.protocol === "https:" && !["localhost", "127.0.0.1"].includes(url.hostname);
  } catch { /* a missing page origin keeps the loopback default */ }
  if (!value) return hosted ? HOSTED_RELAY_URL : DEFAULT_RELAY_URL;
  if (hosted && value === DEFAULT_RELAY_URL) return HOSTED_RELAY_URL;
  return value;
}
export const FOUNDRY_CONNECTION_CODE_LENGTH = 16;

/** Shared secret for the read relay. Sixteen decimal digits; not a password. */
export function generateFoundryConnectionCode(length = FOUNDRY_CONNECTION_CODE_LENGTH) {
  const want = Math.min(Math.max(length, FOUNDRY_CONNECTION_CODE_LENGTH), 128);
  let out = "";
  while (out.length < want) {
    if (globalThis.crypto?.getRandomValues) {
      const bytes = new Uint8Array(want - out.length);
      globalThis.crypto.getRandomValues(bytes);
      for (const byte of bytes) out += String(byte % 10);
    } else {
      out += String(Math.floor(Math.random() * 10));
    }
  }
  return out.slice(0, want);
}

const ACTOR_ID = /^[A-Za-z0-9]{1,32}$/;
// Keep in sync with WandersGuideUI/server/foundry-relay-core.mjs.
const WORLD_ID = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;
const REQUEST_ID = /^[0-9a-f]{16}$/;
const OMIT_KEYS = new Set([
  "biography", "notes", "gmnotes", "privatenotes", "secretnotes",
  "hiddennotes", "secrets", "secret", "description",
]);

// Do not allow a configured relay to transmit a GM's actor data over plain
// HTTP to a remote machine. Loopback HTTP and remote HTTPS are supported.
export function validateRelayUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); }
  catch { throw new Error("Enter a valid WGUI relay URL."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Relay must be an HTTPS origin or a loopback HTTP origin, without a path.");
  }
  return url.origin;
}

export function validateReadConfig({ code, worldId, origin, relayUrl }) {
  const secret = String(code ?? "").trim();
  if (secret.length < 16 || secret.length > 128) {
    throw new Error("Set a connection code of 16 to 128 characters in Wanderer's Guide Import settings.");
  }
  if (typeof worldId !== "string" || !WORLD_ID.test(worldId)) {
    throw new Error("World ID must be 1–64 characters: letters or digits at both ends, with letters, digits, hyphens or underscores inside.");
  }
  let address;
  try { address = new URL(origin); }
  catch { throw new Error("Open a Foundry world in the browser first."); }
  if (!["http:", "https:"].includes(address.protocol) ||
      address.pathname !== "/" || address.search || address.hash ||
      address.username || address.password) {
    throw new Error("Foundry world origin must be an HTTP(S) origin.");
  }
  return { code: secret, worldId, origin: address.origin, relayUrl: validateRelayUrl(relayUrl) };
}

export const LINK_FLAG = "foundry-wanderersguide-import";
/** Character-state keys the WG→Foundry importer wrote. Digest HTML stays off the wire. */
const ACTOR_LINK_KEYS = ["wgId", "host", "wgSelections"];
const ITEM_LINK_KEYS = ["wgItemId", "wgInvId", "wgContentId", "kind", "wgVariable"];

/** Origin comparison for the Wanderer's Guide functions host. Not a world id. */
export function sameFunctionsHost(left, right) {
  const origin = (value) => {
    const text = String(value ?? "").trim().replace(/\/+$/, "");
    if (!text) return null;
    try { return new URL(text).origin; }
    catch { return null; }
  };
  const a = origin(left);
  const b = origin(right);
  return !!a && a === b;
}

/** Present linkage keys only. Missing keys are omitted, never null. */
export function linkageFields(flags, keys) {
  const raw = flags?.[LINK_FLAG];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const key of keys) {
    if (raw[key] == null || raw[key] === "") continue;
    out[key] = raw[key];
  }
  return Object.keys(out).length ? out : null;
}

// Only copy PF2e rules selections. Other flags can carry module secrets or GM data.
function onlyRulesSelections(flags) {
  const selections = flags?.pf2e?.rulesSelections;
  if (!selections || typeof selections !== "object" || Array.isArray(selections)) return {};
  return { pf2e: { rulesSelections: cleanValue(selections) } };
}

function withLinkage(flags, keys) {
  const next = onlyRulesSelections(flags);
  const link = linkageFields(flags, keys);
  if (link) next[LINK_FLAG] = link;
  return next;
}

function cleanValue(value) {
  if (Array.isArray(value)) return value.map(cleanValue);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalized = key.replace(/[\s_-]/g, "").toLowerCase();
    if (OMIT_KEYS.has(normalized)) continue;
    if (key === "flags") {
      result.flags = onlyRulesSelections(entry);
    } else {
      result[key] = cleanValue(entry);
    }
  }
  return result;
}

export function listFoundryCharacters(gameRef) {
  if (!gameRef?.user?.isGM) return [];
  return (gameRef.actors?.contents ?? [])
    .filter((actor) => actor.type === "character" && ACTOR_ID.test(String(actor.id ?? "")))
    .map((actor) => {
      const embedded = actor.items?.contents ?? [];
      const itemName = (kind) => embedded.find((item) => item.type === kind)?.name ?? null;
      const rawLevel = actor.system?.details?.level?.value;
      const folderId = ACTOR_ID.test(String(actor.folder?.id ?? "")) ? String(actor.folder.id) : null;
      return {
        id: actor.id,
        name: String(actor.name ?? ""),
        level: typeof rawLevel === "number" && Number.isFinite(rawLevel) ? rawLevel : null,
        ancestry: itemName("ancestry"),
        className: itemName("class"),
        ...(folderId ? { folderId, folderName: typeof actor.folder?.name === "string" ? actor.folder.name : "" } : {}),
      };
    });
}

function actorNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function itemNumber(value) {
  const raw = value && typeof value === "object" && "value" in value ? value.value : value;
  return actorNumber(raw);
}

/** Fight state only: hit points, conditions, hero points, focus, and spell slots left. */
export function foundryCombatState(actor) {
  if (!actor) return null;
  const hp = actor.system?.attributes?.hp ?? {};
  const conditions = [];
  const spellSlots = [];
  for (const item of actor.items?.contents ?? []) {
    if (item.type === "condition") {
      const name = String(item.name ?? "").trim();
      if (!name) continue;
      const value = itemNumber(item.system?.value);
      conditions.push({ name, ...(value !== undefined ? { value } : {}) });
      continue;
    }
    if (item.type !== "spellcastingEntry") continue;
    const source = String(item.name ?? "").trim() || "Spells";
    const slots = item.system?.slots;
    if (!slots || typeof slots !== "object") continue;
    for (const [key, slot] of Object.entries(slots)) {
      const rank = Number(String(key).replace(/\D/g, ""));
      const max = itemNumber(slot?.max);
      if (!rank || max === undefined) continue;
      const value = itemNumber(slot?.value);
      spellSlots.push({ source, rank, max, value: value ?? max });
    }
  }
  const heroPoints = itemNumber(actor.system?.resources?.heroPoints);
  const focus = itemNumber(actor.system?.resources?.focus);
  const current = actorNumber(hp.value);
  const temp = actorNumber(hp.temp);
  const max = actorNumber(hp.max);
  return {
    ...(current !== undefined ? { hp: current } : {}),
    ...(temp !== undefined ? { hpTemp: temp } : {}),
    ...(max !== undefined ? { hpMax: max } : {}),
    ...(heroPoints !== undefined ? { heroPoints } : {}),
    ...(focus !== undefined ? { focus } : {}),
    conditions,
    spellSlots,
  };
}

/** Identity only for catalog monsters and hazards. A known player sends fight state, not the sheet. */
export function foundryCombatPushBody(gameRef, combat, knownActorIds = null) {
  if (!gameRef?.user?.isGM || !combat) return null;
  const combatId = String(combat.id ?? "");
  if (!ACTOR_ID.test(combatId)) return null;
  const worldId = String(gameRef.world?.id ?? "");
  const combatants = [];
  for (const row of combat.combatants?.contents ?? combat.turns ?? []) {
    const actor = row.actor ?? row.token?.actor;
    if (!actor) continue;
    const initiative = actorNumber(row.initiative);
    const hp = actorNumber(actor.system?.attributes?.hp?.value);
    const hpMax = actorNumber(actor.system?.attributes?.hp?.max);
    if (actor.type === "character") {
      if (!ACTOR_ID.test(String(actor.id ?? ""))) continue;
      const known = knownActorIds instanceof Set && knownActorIds.has(actor.id);
      const source = known ? null : readFoundryCharacter(gameRef, actor.id);
      const combatState = foundryCombatState(actor);
      if (!source && !combatState) continue;
      combatants.push({
        kind: "character",
        actorId: actor.id,
        name: String(actor.name ?? ""),
        ...(initiative !== undefined ? { initiative } : {}),
        ...(hp !== undefined ? { hp } : {}),
        ...(combatState ? { combat: combatState } : {}),
        ...(source ? { actor: source } : {}),
      });
      continue;
    }
    const name = String(actor.name ?? "").trim();
    if (!name) continue;
    const slug = actor.system?.slug ?? actor.system?.details?.slug;
    const level = actorNumber(actor.system?.details?.level?.value);
    const disposition = actorNumber(row.token?.disposition ?? actor.prototypeToken?.disposition);
    combatants.push({
      kind: actor.type === "hazard" ? "hazard" : "creature",
      name,
      ...(typeof slug === "string" && slug ? { slug } : {}),
      ...(level !== undefined ? { level } : {}),
      ...(disposition !== undefined ? { disposition } : {}),
      ...(initiative !== undefined ? { initiative } : {}),
      ...(hp !== undefined ? { hp } : {}),
      ...(hpMax !== undefined ? { hpMax } : {}),
    });
  }
  return {
    worldId,
    combatId,
    name: String(combat.name || combat.scene?.name || "Encounter"),
    combatants,
  };
}

export async function pushFoundryCombat({ fetchImpl = fetch, relayUrl, session, body, signal }) {
  if (!session) throw Object.assign(new Error("Wanderer's Guide did not answer."), { status: 502 });
  const response = await fetchImpl(`${String(relayUrl).replace(/\/$/, "")}/foundry-relay/v1/push`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-WGI-Relay-Session": session },
    body: JSON.stringify(body),
    signal,
    cache: "no-store",
  });
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  if (!response.ok || !json?.ok) {
    throw Object.assign(new Error(json?.message || "Wanderer's Guide did not answer."), { status: response.status });
  }
  return json;
}

export function readFoundryCharacter(gameRef, actorId) {
  if (!gameRef?.user?.isGM || !ACTOR_ID.test(String(actorId ?? ""))) return null;
  const actor = gameRef.actors?.get?.(actorId);
  if (!actor || actor.type !== "character" || typeof actor.toObject !== "function") return null;
  const source = actor.toObject();
  if (!source || typeof source !== "object") return null;
  // The relay separately scrubs biography and flags, but they must not leave
  // the GM's Foundry browser in the first place.
  const cleaned = cleanValue(source);
  cleaned._id = actor.id;
  cleaned.type = "character";
  cleaned.flags = withLinkage(source.flags, ACTOR_LINK_KEYS);
  if (Array.isArray(cleaned.items) && Array.isArray(source.items)) {
    cleaned.items.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      item.flags = withLinkage(source.items[index]?.flags, ITEM_LINK_KEYS);
      const sourceId = source.items[index]?.flags?.core?.sourceId;
      item.foundrySource = typeof sourceId === "string" && sourceId.startsWith("Compendium.") ? "compendium" : "world";
    });
  }
  cleaned.system = cleaned.system && typeof cleaned.system === "object" ? cleaned.system : {};
  cleaned.system.skills = preparedSkillRanks(actor);
  cleaned.system.currency = preparedCurrency(actor);
  return cleaned;
}

function preparedSkillRanks(actor) {
  const skills = {};
  for (const [slug, data] of Object.entries(actor?.system?.skills ?? {})) {
    const rank = Number(data?.rank);
    if (!slug || !Number.isFinite(rank)) continue;
    skills[slug] = { rank };
  }
  return skills;
}

function preparedCurrency(actor) {
  const coins = actor?.inventory?.coins ?? {};
  const amount = (key) => {
    const value = Number(coins[key]);
    return { value: Number.isFinite(value) ? value : 0 };
  };
  return { cp: amount("cp"), sp: amount("sp"), gp: amount("gp"), pp: amount("pp") };
}

const APPLY_KINDS = new Set(["name", "hp_current", "hp_temp", "hero_points", "coins", "item", "spell", "feat", "identity"]);
const APPLY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PACKS_FOR_KIND = {
  item: ["pf2e.equipment-srd"],
  spell: ["pf2e.spells-srd"],
  feat: ["pf2e.feats-srd", "pf2e.classfeatures"],
  ancestry: ["pf2e.ancestries"],
  background: ["pf2e.backgrounds"],
  class: ["pf2e.classes"],
  heritage: ["pf2e.heritages"],
};

export function sanitizeSyncChanges(changes) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 40) return null;
  const clean = [];
  for (const change of changes) {
    if (!change || typeof change !== "object" || !APPLY_KINDS.has(change.kind)) return null;
    if (change.kind === "name") {
      if (typeof change.value !== "string" || !change.value.trim() || change.value.length > 200) return null;
      clean.push({ kind: "name", value: change.value.trim() });
      continue;
    }
    if (change.kind === "hp_current" || change.kind === "hp_temp" || change.kind === "hero_points") {
      if (typeof change.value !== "number" || !Number.isFinite(change.value)) return null;
      clean.push({ kind: change.kind, value: change.value });
      continue;
    }
    if (change.kind === "coins") {
      const coins = change.coins;
      if (!coins || typeof coins !== "object") return null;
      const next = {};
      for (const key of ["cp", "sp", "gp", "pp"]) {
        const value = Number(coins[key]);
        if (!Number.isFinite(value) || value < 0) return null;
        next[key] = value;
      }
      clean.push({ kind: "coins", coins: next });
      continue;
    }
    if (typeof change.slug !== "string" || !APPLY_SLUG.test(change.slug)) return null;
    if (change.kind === "identity") {
      if (!["ancestry", "background", "class", "heritage"].includes(change.slot)) return null;
      clean.push({ kind: "identity", slot: change.slot, slug: change.slug });
      continue;
    }
    clean.push({ kind: change.kind, slug: change.slug, name: typeof change.name === "string" ? change.name.slice(0, 200) : change.slug });
  }
  return clean;
}

async function findPackItem(kind, slug, name) {
  for (const packId of PACKS_FOR_KIND[kind] ?? []) {
    const pack = game.packs?.get?.(packId);
    if (!pack) continue;
    const index = pack.indexed ? pack.index : await pack.getIndex();
    const named = name ? index.filter((entry) => entry.name === name) : [];
    const candidates = named.length ? named : index;
    for (const entry of candidates) {
      const doc = await pack.getDocument(entry._id).catch(() => null);
      if (doc?.system?.slug === slug) return doc;
    }
  }
  return null;
}

async function addPackItem(actor, kind, slug, name) {
  if (actor.items.some((item) => item.system?.slug === slug || (name && item.name === name))) return;
  const doc = await findPackItem(kind, slug, name);
  if (!doc) throw new Error(`No Foundry compendium item for ${slug}.`);
  const data = doc.toObject();
  delete data._id;
  await actor.createEmbeddedDocuments("Item", [data], { render: false });
}

async function replaceIdentityItem(actor, slot, slug) {
  const current = actor.items.filter((item) => item.type === slot);
  if (current.length) await actor.deleteEmbeddedDocuments("Item", current.map((item) => item.id), { render: false });
  await addPackItem(actor, slot, slug);
}

async function setActorCoins(actor, coins) {
  const have = actor.inventory?.coins ?? { cp: 0, sp: 0, gp: 0, pp: 0 };
  const remove = {};
  const add = {};
  for (const key of ["cp", "sp", "gp", "pp"]) {
    const delta = Number(coins[key] ?? 0) - Number(have[key] ?? 0);
    if (delta > 0) add[key] = delta;
    if (delta < 0) remove[key] = -delta;
  }
  if (Object.keys(remove).length) await actor.inventory.removeCoins(remove);
  if (Object.keys(add).length) await actor.inventory.addCoins(add);
}

/** Apply queued Sync rows on the GM's Foundry actor. Unknown kinds never reach this. */
export async function applyFoundrySyncChanges(gameRef, actorId, changes) {
  if (!gameRef?.user?.isGM || !ACTOR_ID.test(String(actorId ?? ""))) return { ok: false, status: 403 };
  const actor = gameRef.actors?.get?.(actorId);
  if (!actor || actor.type !== "character") return { ok: false, status: 403 };
  const clean = sanitizeSyncChanges(changes);
  if (!clean) return { ok: false, status: 400 };
  for (const change of clean) {
    if (change.kind === "name") await actor.update({ name: change.value }, { render: false });
    else if (change.kind === "hp_current") await actor.update({ "system.attributes.hp.value": change.value }, { render: false });
    else if (change.kind === "hp_temp") await actor.update({ "system.attributes.hp.temp": change.value }, { render: false });
    else if (change.kind === "hero_points") await actor.update({ "system.resources.heroPoints.value": change.value }, { render: false });
    else if (change.kind === "coins") await setActorCoins(actor, change.coins);
    else if (change.kind === "item" || change.kind === "spell" || change.kind === "feat") await addPackItem(actor, change.kind, change.slug, change.name);
    else if (change.kind === "identity") await replaceIdentityItem(actor, change.slot, change.slug);
  }
  return { ok: true, applied: clean.length };
}

export function initialRelayStatus() {
  return { status: "disabled", ownsLease: false, reason: "" };
}

let relayStatus = initialRelayStatus();
let relaySession = null;

export function getFoundryRelaySession() {
  return relaySession;
}

export function setFoundryRelaySession(session) {
  relaySession = typeof session === "string" && session.length >= 16 ? session : null;
  return relaySession;
}

export function getFoundryReadRelayStatus() {
  return { ...relayStatus };
}

/** connected requires this tab's lease and an established session. */
export function reduceRelayStatus(current, event) {
  const base = current ?? initialRelayStatus();
  if (event?.type === "disabled") return { status: "disabled", ownsLease: false, reason: event.reason ?? "" };
  if (event?.type === "invalid") return { status: "invalid", ownsLease: false, reason: event.reason ?? "" };
  if (event?.type === "waiting") return { status: "waiting", ownsLease: false, reason: "" };
  if (event?.type === "disconnected") return { status: "disconnected", ownsLease: false, reason: event.reason ?? "" };
  if (event?.type === "connected" && event.ownsLease && event.session) {
    return { status: "connected", ownsLease: true, reason: "" };
  }
  return { ...base };
}

export function setFoundryReadRelayStatus(event) {
  relayStatus = reduceRelayStatus(relayStatus, event);
  return getFoundryReadRelayStatus();
}

export function resetFoundryReadRelayStatus() {
  relayStatus = initialRelayStatus();
}

async function post(fetchImpl, base, path, body, session, signal) {
  const response = await fetchImpl(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(session ? { "X-WGI-Relay-Session": session } : {}),
    },
    body: JSON.stringify(body),
    signal,
    cache: "no-store",
  });
  if (!response.ok) {
    const err = new Error("WGUI relay request failed.");
    err.status = response.status;
    throw err;
  }
  return response.json();
}

function delay(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener?.("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

// This loop is outbound only: a GM browser connects, waits for commands, and
// returns a single character list or source. Never opens an HTTP route in Foundry.
export function jsonUtf8ByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** One browser owner for the relay. A second GM tab waits instead of replacing the session. */
export function createRelayLease({ storage, key, ownerId, ttlMs = 45000, now = () => Date.now() }) {
  const read = () => {
    try { return JSON.parse(storage.getItem(key) || "null"); }
    catch { return null; }
  };
  const write = () => {
    storage.setItem(key, JSON.stringify({ ownerId, expiresAt: now() + ttlMs }));
    return read()?.ownerId === ownerId;
  };
  return {
    tryAcquire() {
      const cur = read();
      if (cur && cur.ownerId !== ownerId && Number(cur.expiresAt) > now()) return false;
      return write();
    },
    /** Extend our lease. Never takes a lease another tab still holds. */
    renew() {
      const cur = read();
      if (!cur || cur.ownerId !== ownerId) return false;
      return write();
    },
    release() {
      if (read()?.ownerId === ownerId) storage.removeItem(key);
    },
  };
}

export async function runFoundryReadRelay({
  gameRef, config, fetchImpl = fetch, signal, onState = () => {},
  backoffMs = 2000, lease = null, leaseWaitMs = 250,
}) {
  if (!gameRef?.user?.isGM) return;
  const settings = validateReadConfig(config);
  let session = null;
  let lastState = "";
  const state = (value) => {
    if (lastState !== value) { lastState = value; onState(value); }
  };
  let renewTimer = null;
  const stopRenew = () => { clearInterval(renewTimer); renewTimer = null; };
  const startRenew = () => {
    stopRenew();
    if (!lease?.renew) return;
    renewTimer = setInterval(() => { lease.renew(); }, 10000);
  };
  if (lease) {
    if (!lease.tryAcquire()) state("waiting");
    while (!signal?.aborted && !lease.tryAcquire()) await delay(leaseWaitMs, signal);
    if (signal?.aborted) return;
    startRenew();
  }
  try {
  while (!signal?.aborted && gameRef.user?.isGM) {
    try {
      if (lease && !lease.renew()) {
        session = null;
        stopRenew();
        state("waiting");
        while (!signal?.aborted && !lease.tryAcquire()) await delay(leaseWaitMs, signal);
        if (signal?.aborted) break;
        startRenew();
      }
      if (!session) {
        const result = await post(fetchImpl, settings.relayUrl, "/foundry-relay/v1/connect", {
          code: settings.code, worldId: settings.worldId, origin: settings.origin,
        }, null, signal);
        if (typeof result.session !== "string" || result.session.length < 16 ||
            result.worldId !== settings.worldId) throw new Error("Invalid WGUI relay session.");
        session = result.session;
        setFoundryRelaySession(session);
        if (!lease || lease.tryAcquire()) state("connected");
      }
      const job = await post(fetchImpl, settings.relayUrl, "/foundry-relay/v1/wait", {}, session, signal);
      if (signal?.aborted) break;
      if (job.type === "idle") continue;
      if (job.type === "bye") { session = null; setFoundryRelaySession(null); continue; }
      if ((job.type !== "list" && job.type !== "actor" && job.type !== "apply") ||
          typeof job.requestId !== "string" || !REQUEST_ID.test(job.requestId)) {
        throw new Error("Invalid WGUI relay job.");
      }
      const reply = { requestId: job.requestId, worldId: settings.worldId };
      if (job.type === "list") {
        reply.ok = true;
        reply.characters = listFoundryCharacters(gameRef);
      } else if (job.type === "apply") {
        const result = await applyFoundrySyncChanges(gameRef, job.actorId, job.changes);
        reply.ok = result.ok === true;
        reply.applied = result.applied ?? 0;
        if (!reply.ok) reply.status = result.status ?? 502;
      } else {
        const actor = readFoundryCharacter(gameRef, job.actorId);
        reply.ok = !!actor;
        if (actor) reply.actor = actor;
        else reply.status = 403;
      }
      // A large actor cannot fit the relay's 1.5MB request limit. Count UTF-8 bytes, not UTF-16 code units.
      if (jsonUtf8ByteLength(reply) > 1400000) {
        reply.ok = false;
        delete reply.actor;
        delete reply.characters;
        reply.status = 502;
      }
      await post(fetchImpl, settings.relayUrl, "/foundry-relay/v1/respond", reply, session, signal);
      if (lease && !lease.renew()) { session = null; setFoundryRelaySession(null); stopRenew(); state("waiting"); await delay(leaseWaitMs, signal); }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") break;
      // Do not log errors/requests: a failed fetch may contain a secret URL
      // or a bearer session token in an environment-specific error string.
      session = null;
      setFoundryRelaySession(null);
      if (lease && !lease.renew()) {
        stopRenew();
        state("waiting");
        continue;
      }
      state("disconnected");
      await delay(backoffMs, signal);
    }
  }
  } finally {
    stopRenew();
    lease?.release();
  }
}
