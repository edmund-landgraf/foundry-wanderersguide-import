const MOD = "blue-fvtt";
const ROOT = `modules/${MOD}/assets`;
const SCENE_NAME = "Blue FVTT";
// Foundry v14's built-in default scene ("Foundry Virtual Tabletop"), created by the new-user tour in an empty world.
// Its background nue/defaultscene/fvtt-background.webp is byte-identical to ui/backgrounds/setup.webp (the orange/red art).
const FOUNDRY_DEFAULT_SCENE_ID = "NUEDEFAULTSCENE0";
const FOUNDRY_DEFAULT_BACKGROUND = "nue/defaultscene/fvtt-background";
// Final art wins automatically if present; otherwise the SVG placeholder is used.
const DEFAULTS = {
  background: [`${ROOT}/water-sky-bg.webp`, `${ROOT}/water-sky-bg-placeholder.svg`],
  pauseIcon: [`${ROOT}/d20-blue.webp`, `${ROOT}/d20-blue-placeholder.svg`]
};

function probe(src) {
  return new Promise(res => { const i = new Image(); i.onload = () => res(true); i.onerror = () => res(false); i.src = foundry.utils.getRoute(src); });
}
async function resolveImage(key) {
  const chosen = game.settings.get(MOD, key);
  const list = chosen ? [chosen, ...DEFAULTS[key]] : DEFAULTS[key];
  for (const src of list) if (await probe(src)) return src;
  return null;
}

let pauseSrc = null;
let backdropSrc = null;

async function applyBackground() {
  const src = await resolveImage("background");
  backdropSrc = src;
  if (!src) return;
  const url = `url('${foundry.utils.getRoute(src)}')`;
  // --background-url feeds #main-background (setup/join layouts only).
  document.body.style.setProperty("--background-url", url);
  document.documentElement.style.setProperty("--background-url", url);
  // Foundry v14 game view has no #main-background: with no scene drawn, canvas#board is hidden and
  // body.game is what shows. Paint the backdrop on html and body, including inline styles so the
  // image wins even if a core cascade layer outranks module CSS.
  document.body.style.setProperty("--blue-fvtt-background", url);
  document.documentElement.style.setProperty("--blue-fvtt-background", url);
  syncNoSceneBackdrop();
}

/** True when neither the active scene nor the viewed canvas scene is a real (non-default) scene. */
function noRealSceneShowing() {
  const active = game.scenes?.active ?? null;
  const viewed = game.scenes?.viewed ?? (typeof canvas !== "undefined" ? canvas?.scene : null) ?? null;
  const live = scene => scene && !isFoundryDefaultScene(scene);
  return !live(active) && !live(viewed);
}

function syncNoSceneBackdrop() {
  const blank = noRealSceneShowing();
  document.body.classList.toggle("blue-fvtt-no-scene", blank);
  if (!blank || !backdropSrc) return;
  const url = `url('${foundry.utils.getRoute(backdropSrc)}')`;
  // Inline body/html backgrounds beat layered core CSS if the canvas is hidden.
  for (const el of [document.documentElement, document.body]) {
    el.style.setProperty("background-color", "#0e1426");
    el.style.setProperty("background-image", url);
    el.style.setProperty("background-repeat", "no-repeat");
    el.style.setProperty("background-position", "center");
    el.style.setProperty("background-size", "cover");
    el.style.setProperty("background-attachment", "fixed");
  }
}
function applySheetTheme() {
  document.body.classList.toggle("blue-fvtt-sheets", game.settings.get(MOD, "sheetTheme"));
}
function applyPause(html) {
  const root = html instanceof HTMLElement ? html : html?.[0] ?? document.getElementById("pause");
  const img = root?.querySelector("img");
  if (img && pauseSrc) img.src = foundry.utils.getRoute(pauseSrc);
}

/** True for Foundry v14's built-in default scene (orange/red fvtt-background.webp). */
function isFoundryDefaultScene(scene) {
  if (!scene) return false;
  if (scene.id === FOUNDRY_DEFAULT_SCENE_ID) return true;
  const srcs = [scene.background?.src];
  const levels = scene.levels?.contents ?? scene.levels ?? [];
  for (const lvl of levels) srcs.push(lvl?.background?.src);
  return srcs.some(s => typeof s === "string" && s.includes(FOUNDRY_DEFAULT_BACKGROUND));
}

/**
 * Decide what the GM client does on ready. Pure function (unit tested).
 * Returns "none" | "activate-existing" | "create".
 *  - A scene other than Foundry's default is active or viewed: never touch it ("none").
 *  - No real scene active/viewed (`!game.scenes.active` / `!canvas.scene`), including worlds
 *    that already have other scenes: activate an existing "Blue FVTT" scene, or create one.
 *  - Foundry's built-in default orange scene is treated as no real scene, so it is replaced
 *    on GM load; a GM who wants it back can activate it again.
 */
function decideDefaultScene({ isGM, activeScene, viewedScene, blueScene }) {
  if (!isGM) return "none";
  if (activeScene && !isFoundryDefaultScene(activeScene)) return "none";
  if (viewedScene && !isFoundryDefaultScene(viewedScene)) return "none";
  if (blueScene) return blueScene.active && (viewedScene === blueScene || !viewedScene) ? "none" : "activate-existing";
  return "create";
}

async function ensureDefaultScene() {
  const scenes = game.scenes;
  const blueScene = scenes.find(s => s.name === SCENE_NAME && !isFoundryDefaultScene(s)) ?? null;
  const action = decideDefaultScene({
    isGM: game.user.isGM,
    activeScene: scenes.active ?? null,
    viewedScene: scenes.viewed ?? canvas?.scene ?? null,
    blueScene
  });
  if (action === "none") return action;
  if (action === "activate-existing") { await blueScene.activate(); return action; }
  const src = backdropSrc ?? (await resolveImage("background")) ?? `${ROOT}/water-sky-bg.webp`;
  const scene = await Scene.create({
    name: SCENE_NAME,
    width: 1672, height: 941, padding: 0,
    background: { src },
    grid: { type: 0 },
    tokenVision: false
  });
  // v14 stores scene backgrounds on levels; set it there too.
  const lvl = scene?.levels?.contents?.[0] ?? scene?.levels?.[0];
  if (lvl && !lvl.background?.src) await lvl.update({ "background.src": src });
  await scene?.activate();
  return action;
}

Hooks.once("init", () => {
  document.body.classList.add("blue-fvtt");
  const reg = (key, name, hint, extra) => game.settings.register(MOD, key, { name, hint, scope: "world", config: true, ...extra });
  reg("background", "Background image", "Shown behind the UI when no scene is active. Blank = assets/water-sky-bg.webp (or placeholder).",
    { type: String, default: "", filePicker: "image", onChange: applyBackground });
  reg("pauseIcon", "Pause icon (d20)", "Spinning image on GAME PAUSED. Blank = assets/d20-blue.webp (or placeholder).",
    { type: String, default: "", filePicker: "image", onChange: async () => { pauseSrc = await resolveImage("pauseIcon"); ui.pause?.render(); } });
  reg("sheetTheme", "Dark blue PF2e sheets", "Recolor the crimson PF2e character sheet dark blue.",
    { type: Boolean, default: true, onChange: applySheetTheme });
});

Hooks.once("setup", async () => {
  applySheetTheme();
  await applyBackground();
  pauseSrc = await resolveImage("pauseIcon");
});

Hooks.on("renderGamePause", (app, html) => applyPause(html));

Hooks.once("ready", () => { applyPause(); ui.pause?.render(); syncNoSceneBackdrop(); });
Hooks.on("canvasReady", () => syncNoSceneBackdrop());
Hooks.on("canvasTearDown", () => syncNoSceneBackdrop());
// Default scene: a GM client makes sure the blue backdrop shows when no real scene is active.
// See decideDefaultScene for the rules (never hijacks an active non-default scene).
Hooks.once("ready", async () => { await ensureDefaultScene(); syncNoSceneBackdrop(); });

// Exposed for unit tests (no effect in Foundry).
globalThis.BlueFvtt = { isFoundryDefaultScene, decideDefaultScene, ensureDefaultScene, noRealSceneShowing };
