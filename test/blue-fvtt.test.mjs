import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const jsPath = new URL("../modules/blue-fvtt/scripts/blue-fvtt.js", import.meta.url);
const cssPath = new URL("../modules/blue-fvtt/styles/blue-fvtt.css", import.meta.url);
const source = readFileSync(jsPath, "utf8");
const css = readFileSync(cssPath, "utf8");

function loadModule() {
  const hooks = [];
  const makeEl = () => {
    const el = {
      classes: new Set(),
      props: {},
      classList: {
        add(c) { el.classes.add(c); },
        toggle(c, on) { if (on) el.classes.add(c); else el.classes.delete(c); }
      },
      style: { setProperty(k, v) { el.props[k] = v; } }
    };
    return el;
  };
  const body = makeEl();
  const documentElement = makeEl();
  const context = {
    console,
    Hooks: {
      once(name, fn) { hooks.push([name, fn]); },
      on(name, fn) { hooks.push([name, fn]); }
    },
    document: { body, documentElement, getElementById() { return null; } },
    Image: class {},
    HTMLElement: class {},
    foundry: { utils: { getRoute: s => s } },
    game: { scenes: { active: null, viewed: null }, user: { isGM: true } },
    canvas: { scene: null }
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return { context, hooks, body, documentElement };
}

const nue = { id: "NUEDEFAULTSCENE0", name: "Foundry Virtual Tabletop", active: true, levels: { contents: [{ background: { src: "nue/defaultscene/fvtt-background.webp" } }] } };
const adventure = { id: "abc123", name: "Act 1", active: true };
const blue = (active = false) => ({ id: "blue1", name: "Blue FVTT", active });

test("blue-fvtt.js loads and exposes decision helpers", () => {
  const { context } = loadModule();
  assert.equal(typeof context.BlueFvtt.decideDefaultScene, "function");
  assert.equal(typeof context.BlueFvtt.isFoundryDefaultScene, "function");
  assert.equal(typeof context.BlueFvtt.noRealSceneShowing, "function");
});

test("recognizes Foundry v14's built-in default scene by id or level background", () => {
  const { context } = loadModule();
  const f = context.BlueFvtt.isFoundryDefaultScene;
  assert.equal(f(nue), true);
  assert.equal(f({ id: "x", levels: [{ background: { src: "nue/defaultscene/fvtt-background.webp" } }] }), true);
  assert.equal(f(adventure), false);
  assert.equal(f(null), false);
});

test("ready decision never hijacks an active or viewed adventure scene", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  assert.equal(d({ isGM: true, sceneCount: 6, activeScene: adventure, viewedScene: adventure, blueScene: null }), "none");
  assert.equal(d({ isGM: true, sceneCount: 7, activeScene: adventure, viewedScene: adventure, blueScene: blue() }), "none");
  // GM viewing an adventure scene while nothing is active.
  assert.equal(d({ isGM: true, sceneCount: 6, activeScene: null, viewedScene: adventure, blueScene: blue() }), "none");
  // Active adventure scene, GM viewing Foundry default: still leave it.
  assert.equal(d({ isGM: true, sceneCount: 7, activeScene: adventure, viewedScene: nue, blueScene: null }), "none");
});

test("ready decision does nothing for players", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  assert.equal(d({ isGM: false, sceneCount: 0, activeScene: null, viewedScene: null, blueScene: null }), "none");
  assert.equal(d({ isGM: false, sceneCount: 6, activeScene: null, viewedScene: null, blueScene: blue() }), "none");
});

test("empty world creates the Blue FVTT scene", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  assert.equal(d({ isGM: true, sceneCount: 0, activeScene: null, viewedScene: null, blueScene: null }), "create");
});

test("world with scenes but none active: activate existing Blue FVTT, else create it", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  assert.equal(d({ isGM: true, sceneCount: 6, activeScene: null, viewedScene: null, blueScene: blue() }), "activate-existing");
  assert.equal(d({ isGM: true, sceneCount: 6, activeScene: null, viewedScene: null, blueScene: null }), "create");
});

test("Foundry's default orange scene showing: switch to Blue FVTT (activate or create)", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  assert.equal(d({ isGM: true, sceneCount: 7, activeScene: nue, viewedScene: nue, blueScene: blue() }), "activate-existing");
  assert.equal(d({ isGM: true, sceneCount: 7, activeScene: nue, viewedScene: nue, blueScene: null }), "create");
  assert.equal(d({ isGM: true, sceneCount: 1, activeScene: null, viewedScene: nue, blueScene: null }), "create");
});

test("already showing the Blue FVTT scene: do nothing", () => {
  const d = loadModule().context.BlueFvtt.decideDefaultScene;
  const b = blue(true);
  assert.equal(d({ isGM: true, sceneCount: 3, activeScene: b, viewedScene: b, blueScene: b }), "none");
});

test("ready hook no longer bails just because the world has scenes", () => {
  assert.doesNotMatch(source, /game\.scenes\.size > 0\) return/);
});

test("noRealSceneShowing is true only when no adventure scene is active or viewed", () => {
  const { context } = loadModule();
  context.game.scenes.active = null;
  context.game.scenes.viewed = null;
  context.canvas.scene = null;
  assert.equal(context.BlueFvtt.noRealSceneShowing(), true);
  context.game.scenes.active = adventure;
  context.canvas.scene = adventure;
  assert.equal(context.BlueFvtt.noRealSceneShowing(), false);
  context.game.scenes.active = nue;
  context.game.scenes.viewed = nue;
  context.canvas.scene = nue;
  assert.equal(context.BlueFvtt.noRealSceneShowing(), true);
});

test("CSS paints the v14 game-view backdrop on body.game, html, and a blank #board", () => {
  const rule = css.match(/body\.blue-fvtt\.game[\s\S]*?\{[^}]*\}/);
  assert.ok(rule, "missing body.blue-fvtt.game rule");
  assert.match(css, /html:has\(body\.blue-fvtt\)/);
  assert.match(css, /background-image:\s*var\(--blue-fvtt-background\)\s*!important/);
  assert.match(css, /background-size:\s*cover\s*!important/);
  assert.match(css, /--blue-fvtt-background:\s*var\(--background-url,\s*url\("\.\.\/assets\/water-sky-bg\.webp"\)\)/);
  assert.match(css, /body\.blue-fvtt\.blue-fvtt-no-scene #board/);
  assert.match(css, /#main-background/);
});

test("applyBackground sets --blue-fvtt-background on body for the configured image", () => {
  assert.match(source, /document\.body\.style\.setProperty\("--blue-fvtt-background"/);
  assert.match(source, /document\.documentElement\.style\.setProperty\("--blue-fvtt-background"/);
  assert.match(source, /blue-fvtt-no-scene/);
});
