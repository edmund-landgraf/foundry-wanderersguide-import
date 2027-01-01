import test from "node:test";
import assert from "node:assert/strict";
import {
  validateRelayUrl, validateReadConfig, listFoundryCharacters,
  readFoundryCharacter, sanitizeSyncChanges, runFoundryReadRelay, jsonUtf8ByteLength, createRelayLease,
  sameFunctionsHost, reduceRelayStatus, initialRelayStatus, LINK_FLAG,
  generateFoundryConnectionCode, relayUrlForWorld, HOSTED_RELAY_URL, DEFAULT_RELAY_URL,
  foundryCombatPushBody,
  foundryCombatState,
  pushFoundryCombat,
} from "../scripts/foundry-read-relay.js";

const CODE = "random-test-code-0123456789";
const config = {
  code: CODE,
  worldId: "price-of-prophecy-test",
  origin: "http://localhost:30000",
  relayUrl: "http://127.0.0.1:8787",
};

function fixture({ isGM = true } = {}) {
  const actor = {
    id: "ACTOR123", type: "character", name: "Kota",
    folder: { id: "PARTY1", name: "The Party" },
    system: { details: { level: { value: 3 } }, skills: { stealth: { rank: 1, totalModifier: 7 } } },
    inventory: { coins: { cp: 0, sp: 2, gp: 5, pp: 0 } },
    items: { contents: [
      { type: "class", name: "Rogue" },
      { type: "ancestry", name: "Human" },
      { type: "feat", name: "Nimble Dodge" },
    ] },
    toObject: () => ({
      _id: "ACTOR123", name: "Kota", type: "character",
      system: {
        details: {
          level: { value: 3 },
          biography: { gmNotes: "GM-only secret" },
          privateNotes: "private text",
        },
        attributes: { hp: { value: 22 } },
      },
      flags: {
        someModule: { password: "secret" },
        pf2e: { rulesSelections: { skill: "stealth" }, gmNotes: "never export" },
        "foundry-wanderersguide-import": { wgId: 42, host: "https://amba.wandersguide.site/functions/v1/", importDigest: "secret digest", wgLeftovers: { note: "secret leftover" }, wgSelections: { "class-feature-1_op": "88" } },
      },
      items: [{
        _id: "ITEM123", name: "Nimble Dodge", type: "feat",
        system: {
          description: { value: "private item description" },
          level: { value: 1 },
          flags: { "foundry-wanderersguide-import": { wgItemId: 9 } },
        },
        flags: {
          core: { sourceId: "Compendium.pf2e.feats-srd.Item.nimble" },
          myModule: { privateNotes: "private" },
          pf2e: { rulesSelections: { choice: "yes" } },
          "foundry-wanderersguide-import": { wgItemId: 7, wgInvId: 3, wgContentId: 88, kind: "feat", importDigest: "item digest" },
        },
      }],
    }),
  };
  const npc = { id: "NPC123", type: "npc", name: "NPC" };
  return {
    user: { isGM },
    actors: { contents: [actor, npc], get: (id) => id === actor.id ? actor : npc },
  };
}

test("a hosted Foundry page uses the HTTPS relay instead of a saved loopback default", () => {
  assert.equal(relayUrlForWorld("https://foundry.unwhelm.net", ""), HOSTED_RELAY_URL);
  assert.equal(relayUrlForWorld("https://foundry.unwhelm.net", DEFAULT_RELAY_URL), HOSTED_RELAY_URL);
  assert.equal(relayUrlForWorld("https://foundry.unwhelm.net", "https://relay.example.org"), "https://relay.example.org");
  assert.equal(relayUrlForWorld("http://localhost:30000", ""), DEFAULT_RELAY_URL);
});

test("connection code generator returns sixteen decimal digits", () => {
  const code = generateFoundryConnectionCode();
  assert.match(code, /^\d{16}$/);
});

test("relay accepts only HTTPS or loopback HTTP and never a credentialed URL", () => {
  assert.equal(validateRelayUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.equal(validateRelayUrl("https://relay.example.org"), "https://relay.example.org");
  assert.throws(() => validateRelayUrl("http://relay.example.org"));
  assert.throws(() => validateRelayUrl("http://127.0.0.1:8787/private"));
  assert.throws(() => validateRelayUrl("https://name:secret@relay.example.org"));
});

test("connection credentials validate before any relay call", () => {
  assert.equal(validateReadConfig(config).code, CODE);
  assert.throws(() => validateReadConfig({ ...config, code: "short" }));
  for (const worldId of ['price-of-prophecy-test','the-price-of-prophecy','World_A-2','a','a'.repeat(64)]) {
    assert.equal(validateReadConfig({...config,worldId}).worldId,worldId);
  }
  for (const worldId of ['../x','a/b','a\\b','','a b','a'.repeat(65),'-world','world-','_world','world_','a.b','a\n',null,123]) {
    assert.throws(()=>validateReadConfig({...config,worldId}),/World ID must be/);
  }
  assert.throws(() => validateReadConfig({ ...config, origin: "http://localhost:30000/game" }));
});

test("GM sees only PC summaries, never NPCs or secret notes", () => {
  assert.deepEqual(listFoundryCharacters(fixture()), [{
    id: "ACTOR123", name: "Kota", level: 3, ancestry: "Human", className: "Rogue",
    folderId: "PARTY1", folderName: "The Party",
  }]);
  assert.deepEqual(listFoundryCharacters(fixture({ isGM: false })), []);
});

test("actor source strips biographies, private notes, descriptions and arbitrary flags", () => {
  const data = readFoundryCharacter(fixture(), "ACTOR123");
  assert.equal(data._id, "ACTOR123");
  assert.equal(data.system.details.level.value, 3);
  assert.equal(data.system.attributes.hp.value, 22);
  assert.deepEqual(data.system.skills, { stealth: { rank: 1 } });
  assert.deepEqual(data.system.currency, { cp: { value: 0 }, sp: { value: 2 }, gp: { value: 5 }, pp: { value: 0 } });
  assert.deepEqual(data.flags, {
    pf2e: { rulesSelections: { skill: "stealth" } },
    [LINK_FLAG]: { wgId: 42, host: "https://amba.wandersguide.site/functions/v1/", wgSelections: { "class-feature-1_op": "88" } },
  });
  assert.deepEqual(data.items[0].flags, {
    pf2e: { rulesSelections: { choice: "yes" } },
    [LINK_FLAG]: { wgItemId: 7, wgInvId: 3, wgContentId: 88, kind: "feat" },
  });
  assert.equal(data.items[0].system.flags?.[LINK_FLAG], undefined);
  assert.equal(data.items[0].foundrySource, "compendium");
  const json = JSON.stringify(data);
  for (const forbidden of ["GM-only secret", "private text", "private item description", "someModule", "myModule", "gmNotes", "secret digest", "secret leftover", "item digest"]) {
    assert.equal(json.includes(forbidden), false, "should not export " + forbidden);
  }
  assert.equal(sameFunctionsHost("https://amba.wandersguide.site/functions/v1/", "https://amba.wandersguide.site"), true);
  assert.equal(sameFunctionsHost("https://amba.wandersguide.site", "http://amba.wandersguide.site"), false);
  assert.equal(sameFunctionsHost("https://amba.wandersguide.site", "price-of-prophecy-test"), false);
  const bare = readFoundryCharacter({
    user: { isGM: true },
    actors: { get: () => ({ id: "ACTOR123", type: "character", toObject: () => ({ _id: "ACTOR123", name: "Bare", flags: { "foundry-wanderersguide-import": {} }, items: [] }) }) },
  }, "ACTOR123");
  assert.equal(Object.hasOwn(bare.flags, LINK_FLAG), false);
  assert.equal(readFoundryCharacter(fixture({ isGM: false }), "ACTOR123"), null);
  assert.equal(readFoundryCharacter(fixture(), "NPC123"), null);
  assert.equal(readFoundryCharacter(fixture(), "../etc/passwd"), null);
  assert.equal(readFoundryCharacter(fixture(), "ACTOR-123"), null);
});

test("GM client connects, waits, responds to list and one actor, then stops", async () => {
  const controller = new AbortController();
  const calls = [];
  const states = [];
  const jobs = [
    { type: "list", requestId: "0123456789abcdef" },
    { type: "actor", actorId: "ACTOR123", requestId: "0123456789abcdee" },
  ];
  const fetchImpl = async (url, options) => {
    calls.push({ path: new URL(url).pathname, body: JSON.parse(options.body), headers: options.headers });
    let body = { ok: true };
    if (url.endsWith("/connect")) body = { worldId: "price-of-prophecy-test", session: "opaque-session-0123456789" };
    if (url.endsWith("/wait")) body = jobs.shift() ?? { type: "idle" };
    if (url.endsWith("/respond") && jobs.length === 0) controller.abort();
    return { ok: true, json: async () => body };
  };
  await runFoundryReadRelay({
    gameRef: fixture(), config, fetchImpl, signal: controller.signal,
    onState: (state) => states.push(state),
    backoffMs: 0,
  });
  assert.deepEqual(calls.map((x) => x.path), [
    "/foundry-relay/v1/connect", "/foundry-relay/v1/wait", "/foundry-relay/v1/respond",
    "/foundry-relay/v1/wait", "/foundry-relay/v1/respond",
  ]);
  assert.equal(calls[0].body.code, CODE);
  assert.equal(calls[0].body.worldId, config.worldId);
  assert.equal(calls[2].body.worldId, config.worldId);
  assert.equal(calls[4].body.worldId, config.worldId);
  assert.deepEqual(calls[2].body.characters[0].name, "Kota");
  assert.equal(calls[4].body.actor._id, "ACTOR123");
  assert.equal(calls[1].headers["X-WGI-Relay-Session"], "opaque-session-0123456789");
  assert.deepEqual(states, ["connected"]);
});

test("actor read refuses unknown IDs without exposing other actors", async () => {
  const controller = new AbortController();
  let responseBody;
  let n = 0;
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/connect")) return { ok: true, json: async () => ({ session: "opaque-session-0123456789", worldId: "price-of-prophecy-test" }) };
    if (path.endsWith("/wait")) return { ok: true, json: async () => ({ type: "actor", actorId: "NPC123", requestId: "0123456789abcdef" }) };
    if (path.endsWith("/respond")) {
      responseBody = JSON.parse(options.body);
      controller.abort();
      n++;
      return { ok: true, json: async () => ({ ok: true }) };
    }
  };
  await runFoundryReadRelay({ gameRef: fixture(), config, fetchImpl, signal: controller.signal });
  assert.equal(n, 1);
  assert.equal(responseBody.ok, false);
  assert.equal(responseBody.actor, undefined);
  assert.equal(responseBody.status, 403);
});

test("relay size uses UTF-8 bytes and a second tab does not take the lease", async () => {
  const wide = "あ".repeat(500000);
  assert.ok(wide.length < 1400000);
  assert.ok(jsonUtf8ByteLength(wide) > 1400000);
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const now = () => 1_000;
  const first = createRelayLease({ storage, key: "relay", ownerId: "tab-a", ttlMs: 60_000, now });
  const second = createRelayLease({ storage, key: "relay", ownerId: "tab-b", ttlMs: 60_000, now });
  assert.equal(first.tryAcquire(), true);
  assert.equal(second.tryAcquire(), false);
  let called = false;
  const controller = new AbortController();
  const waiting = runFoundryReadRelay({
    gameRef: fixture(), config, signal: controller.signal, leaseWaitMs: 15,
    lease: second,
    fetchImpl: async () => { called = true; return { ok: true, json: async () => ({}) }; },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(called, false);
  controller.abort();
  await waiting;
  first.release();
  assert.equal(second.tryAcquire(), true);
});

test("relay status is connected only with a lease and a session", () => {
  let status = initialRelayStatus();
  status = reduceRelayStatus(status, { type: "invalid", reason: "bad world" });
  assert.equal(status.status, "invalid");
  status = reduceRelayStatus(status, { type: "waiting" });
  assert.deepEqual(status, { status: "waiting", ownsLease: false, reason: "" });
  status = reduceRelayStatus(status, { type: "connected", ownsLease: true, session: false });
  assert.equal(status.status, "waiting");
  status = reduceRelayStatus(status, { type: "connected", ownsLease: false, session: true });
  assert.equal(status.status, "waiting");
  status = reduceRelayStatus(status, { type: "connected", ownsLease: true, session: true });
  assert.deepEqual(status, { status: "connected", ownsLease: true, reason: "" });
  status = reduceRelayStatus(status, { type: "waiting" });
  assert.equal(status.status, "waiting");
  status = reduceRelayStatus(status, { type: "connected", ownsLease: true, session: true });
  status = reduceRelayStatus(status, { type: "disconnected" });
  assert.equal(status.status, "disconnected");
  status = reduceRelayStatus(status, { type: "disabled", reason: "Set a code." });
  assert.equal(status.status, "disabled");
});

test("a tab blocked on the lease reports waiting, not disconnected", async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const now = () => 5_000;
  const holder = createRelayLease({ storage, key: "relay-wait", ownerId: "tab-a", ttlMs: 60_000, now });
  const waiter = createRelayLease({ storage, key: "relay-wait", ownerId: "tab-b", ttlMs: 60_000, now });
  assert.equal(holder.tryAcquire(), true);
  const states = [];
  const controller = new AbortController();
  const pending = runFoundryReadRelay({
    gameRef: fixture(), config, signal: controller.signal, lease: waiter, leaseWaitMs: 20,
    onState: (state) => states.push(state),
    fetchImpl: async () => { throw new Error("should not connect"); },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort();
  await pending;
  assert.deepEqual(states, ["waiting"]);
  holder.release();
});

test("a tab that lost the lease does not reconnect and replace the session", async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  let clock = 1_000;
  const now = () => clock;
  const leader = createRelayLease({ storage, key: "relay-lost", ownerId: "tab-a", ttlMs: 1_000, now });
  const other = createRelayLease({ storage, key: "relay-lost", ownerId: "tab-b", ttlMs: 60_000, now });
  const paths = [];
  const controller = new AbortController();
  const states = [];
  const pending = runFoundryReadRelay({
    gameRef: fixture(), config, signal: controller.signal, lease: leader, backoffMs: 0, leaseWaitMs: 30,
    onState: (state) => states.push(state),
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith("/connect")) {
        return { ok: true, json: async () => ({ session: "opaque-session-0123456789", worldId: "price-of-prophecy-test" }) };
      }
      clock = 10_000;
      assert.equal(other.tryAcquire(), true);
      return { ok: false, status: 401, json: async () => ({ message: "Connection code rejected." }) };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await pending;
  assert.deepEqual(paths, ["/foundry-relay/v1/connect", "/foundry-relay/v1/wait"]);
  assert.equal(states.at(-1), "waiting");
  assert.equal(other.renew(), true);
});

test("a combat push sends the player actor and only a monster name", () => {
  const pc = {
    id: "ACTOR123", type: "character", name: "Kota",
    system: { attributes: { hp: { value: 20, max: 30 } }, details: { level: { value: 3 } } },
    toObject() { return { name: "Kota", items: [{ name: "Heal", type: "spell" }], system: { skills: { stealth: { rank: 1 } } } }; },
  };
  const goblin = {
    id: "GOBLIN1", type: "npc", name: "Goblin Warrior",
    system: { slug: "goblin-warrior", attributes: { hp: { value: 6, max: 6 } }, items: [{ name: "Dogslicer" }] },
  };
  const gameRef = {
    user: { isGM: true },
    world: { id: "price-of-prophecy-test" },
    actors: { get: (id) => (id === "ACTOR123" ? pc : null) },
  };
  const body = foundryCombatPushBody(gameRef, {
    id: "combat1",
    name: "Ambush",
    combatants: { contents: [
      { actor: pc, initiative: 14, token: { disposition: 1 } },
      { actor: goblin, initiative: 8, token: { disposition: -1 } },
    ] },
  });
  assert.equal(body.combatants[0].kind, "character");
  assert.equal(body.combatants[0].actor.items[0].name, "Heal");
  assert.equal(body.combatants[1].kind, "creature");
  assert.equal(body.combatants[1].name, "Goblin Warrior");
  assert.equal(body.combatants[1].slug, "goblin-warrior");
  assert.equal(body.combatants[1].items, undefined);
  assert.equal(body.combatants[1].disposition, -1);
});

test("a known player push sends fight state and leaves the sheet off the wire", () => {
  const pc = {
    id: "ACTOR123", type: "character", name: "Kota",
    system: {
      attributes: { hp: { value: 8, temp: 2, max: 30 } },
      resources: { heroPoints: { value: 1 }, focus: { value: 0 } },
      details: { level: { value: 3 } },
      abilities: { dex: { mod: 1 } },
    },
    items: { contents: [
      { type: "condition", name: "Frightened", system: { value: { value: 1 } } },
      { type: "spellcastingEntry", name: "Arcane", system: { slots: { slot1: { max: 2, value: 1 } } } },
      { type: "background", name: "Scholar" },
    ] },
    toObject() { return { name: "Kota", system: { details: { level: { value: 3 } } } }; },
  };
  const gameRef = {
    user: { isGM: true },
    world: { id: "price-of-prophecy-test" },
    actors: { get: () => pc },
  };
  const body = foundryCombatPushBody(gameRef, {
    id: "combat1",
    combatants: { contents: [{ actor: pc, initiative: 12 }] },
  }, new Set(["ACTOR123"]));
  assert.equal(body.combatants[0].actor, undefined);
  assert.equal(body.combatants[0].combat.hp, 8);
  assert.equal(body.combatants[0].combat.hpTemp, 2);
  assert.equal(body.combatants[0].combat.heroPoints, 1);
  assert.equal(body.combatants[0].combat.conditions[0].name, "Frightened");
  assert.equal(body.combatants[0].combat.spellSlots[0].value, 1);
  assert.equal(foundryCombatState(pc).focus, 0);
  assert.equal(JSON.stringify(body).includes("Scholar"), false);
  assert.equal(JSON.stringify(body).includes("dex"), false);
});

test("a combat push marks hazards and ignores a non-GM or a nameless monster", () => {
  const pit = { id: "PIT1", type: "hazard", name: "Hidden Pit", system: { details: { disable: "secret lever" } } };
  const blank = { id: "BLANK1", type: "npc", name: "   ", system: {} };
  const gameRef = {
    user: { isGM: true },
    world: { id: "price-of-prophecy-test" },
    actors: { get: () => null },
  };
  const body = foundryCombatPushBody(gameRef, {
    id: "combat9",
    name: "",
    scene: { name: "Cellar" },
    combatants: { contents: [
      { actor: pit, token: { disposition: -1 } },
      { actor: blank },
    ] },
  });
  assert.equal(body.name, "Cellar");
  assert.equal(body.combatants.length, 1);
  assert.equal(body.combatants[0].kind, "hazard");
  assert.equal(body.combatants[0].system, undefined);
  assert.equal(foundryCombatPushBody({ user: { isGM: false }, world: { id: "price-of-prophecy-test" } }, { id: "combat9" }), null);
});

test("pushFoundryCombat posts the combat on the session and fails without one", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true, encounterId: 11, message: "Created.", linkedActorIds: ["ACTOR123"] }) };
  };
  await assert.rejects(() => pushFoundryCombat({ fetchImpl, relayUrl: "http://127.0.0.1:8787", session: null, body: {} }), /did not answer/);
  const result = await pushFoundryCombat({
    fetchImpl,
    relayUrl: "http://127.0.0.1:8787",
    session: "opaque-session-0123456789",
    body: { combatId: "combat1", worldId: "price-of-prophecy-test", combatants: [] },
  });
  assert.equal(calls[0].url, "http://127.0.0.1:8787/foundry-relay/v1/push");
  assert.equal(calls[0].init.headers["X-WGI-Relay-Session"], "opaque-session-0123456789");
  assert.equal(result.encounterId, 11);
  assert.deepEqual(result.linkedActorIds, ["ACTOR123"]);
});

test("queued Sync writes accept only mapped row kinds", () => {
  assert.deepEqual(sanitizeSyncChanges([{ kind: "feat", slug: "quick-identification", name: "Quick Identification" }]), [
    { kind: "feat", slug: "quick-identification", name: "Quick Identification" },
  ]);
  assert.equal(sanitizeSyncChanges([{ kind: "eval", slug: "quick-identification" }]), null);
  assert.equal(sanitizeSyncChanges([{ kind: "feat", slug: "../x" }]), null);
});

test("non-GM clients do not contact the relay", async () => {
  let called = false;
  await runFoundryReadRelay({
    gameRef: fixture({ isGM: false }), config,
    fetchImpl: async () => { called = true; throw Error("should not call"); },
  });
  assert.equal(called, false);
});
